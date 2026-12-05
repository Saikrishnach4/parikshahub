import { desc, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { Queues } from '../../contracts/topology';
import { config } from '../../lib/config';
import { resetTables } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { requireRole, requireSelfOrStaff } from '../../lib/http';
import { enqueueJobs } from '../../lib/outbox';
import type { Runtime } from '../../lib/runtime';
import { queueBulkGeneration } from './admit-cards';
import { hashAssignments } from './allocation';
import { admitCards, allocationRuns, centres, seats, slots } from './schema';

export const CHAOS_KEY = (worker: string) => `ph:chaos:${worker}`;

export function registerRoutes(app: Express, rt: Runtime): void {
  app.post('/centres/import', async (req, res) => {
    requireRole(req, 'controller');
    const list = z
      .array(z.object({ centreId: z.string(), code: z.string(), name: z.string(), district: z.string(), seats: z.number().int().positive(), groundFloorSeats: z.number().int().min(0), scribeSeats: z.number().int().min(0) }))
      .parse(req.body.centres);
    await rt.db.transaction(async (tx) => {
      for (const c of list) {
        await tx
          .insert(centres)
          .values({ id: c.centreId, code: c.code, name: c.name, district: c.district, seats: c.seats, groundFloorSeats: c.groundFloorSeats, scribeSeats: c.scribeSeats })
          .onConflictDoNothing();
        await tx
          .insert(slots)
          .values([1, 2, 3].map((shift) => ({ centreId: c.centreId, shift, capacity: c.seats })))
          .onConflictDoNothing();
      }
    });
    res.json({ imported: list.length });
  });

  app.get('/candidates/summary', async (req, res) => {
    requireRole(req, 'controller');
    const [row] = await rows(rt.db, sql`select count(*)::int as known, count(*) filter (where fee_settled)::int as fee_settled from candidates`);
    res.json(row);
  });

  app.get('/centres', async (req, res) => {
    requireRole(req, 'controller', 'helpdesk');
    const list = await rows(rt.db, sql`
      select c.*, coalesce(json_agg(json_build_object('shift', s.shift, 'capacity', s.capacity, 'allocated', s.allocated) order by s.shift), '[]') as slots
      from centres c left join slots s on s.centre_id = c.id group by c.id order by c.code`);
    res.json(list);
  });

  /** Start an allocation run in the background. dryRun computes and hashes without saving seats. */
  app.post('/allocation/runs', async (req, res) => {
    requireRole(req, 'controller');
    const dryRun = Boolean(req.body?.dryRun);
    const run = await rt.db.transaction(async (tx) => {
      const [created] = await tx.insert(allocationRuns).values({ kind: 'FULL', dryRun, status: 'QUEUED', createdAt: rt.clock.now() }).returning();
      await enqueueJobs(tx, [{ queue: Queues.allocation, type: 'allocation.run', payload: { runId: created.id }, priority: 5 }]);
      return created;
    });
    res.status(202).json(run);
  });

  app.get('/allocation/runs', async (req, res) => {
    requireRole(req, 'controller');
    res.json(await rt.db.select().from(allocationRuns).orderBy(desc(allocationRuns.createdAt)).limit(20));
  });

  app.get('/allocation/runs/:id', async (req, res) => {
    requireRole(req, 'controller');
    const [run] = await rt.db.select().from(allocationRuns).where(eq(allocationRuns.id, req.params.id));
    if (!run) throw new HttpError(404, 'No such run', 'not_found');
    res.json(run);
  });

  /** Checks invariants 2 and 3 directly against the stored seats. */
  app.get('/allocation/check', async (req, res) => {
    requireRole(req, 'controller');
    const overfilled = await rows(rt.db, sql`
      select s.centre_id, s.shift, s.capacity, count(st.*)::int as seated
      from slots s left join seats st on st.centre_id = s.centre_id and st.shift = s.shift
      group by s.centre_id, s.shift, s.capacity having count(st.*) > s.capacity`);
    const inCancelled = await rows(rt.db, sql`
      select count(*)::int as n from seats st join centres c on c.id = st.centre_id where c.status = 'CANCELLED'`);
    const accessibilityMisses = await rows(rt.db, sql`
      select st.applicant_id from seats st join candidates c on c.applicant_id = st.applicant_id
      join centres ce on ce.id = st.centre_id
      where (c.needs_ground_floor or c.needs_scribe) and (not st.ground_floor or st.seat_no > ce.ground_floor_seats)`);
    const scribeOver = await rows(rt.db, sql`
      select st.centre_id, st.shift, count(*)::int as scribes, max(ce.scribe_seats) as places
      from seats st join candidates c on c.applicant_id = st.applicant_id join centres ce on ce.id = st.centre_id
      where c.needs_scribe group by st.centre_id, st.shift having count(*) > max(ce.scribe_seats)`);
    const unseated = await rows<{ n: number }>(rt.db, sql`
      select count(*)::int as n from candidates c where c.fee_settled and not exists (select 1 from seats s where s.applicant_id = c.applicant_id)`);
    const all = await rt.db.select().from(seats).orderBy(seats.applicantId);
    const seatHash = hashAssignments(all.map((s) => ({ ...s, centreCode: '', district: '' })));
    res.json({
      seated: all.length,
      unseated: unseated[0].n,
      seatHash,
      overfilled,
      seatedInCancelledCentre: (inCancelled[0] as { n: number }).n,
      accessibilityMisses: accessibilityMisses.length,
      scribeOver,
    });
  });

  app.post('/centres/:id/cancel', async (req, res) => {
    requireRole(req, 'controller');
    const reason = z.string().min(3).parse(req.body?.reason ?? 'Centre unavailable');
    const run = await rt.db.transaction(async (tx) => {
      const [centre] = await tx.update(centres).set({ status: 'CANCELLED', cancelReason: reason }).where(eq(centres.id, req.params.id)).returning();
      if (!centre) throw new HttpError(404, 'No such centre', 'not_found');
      const [created] = await tx
        .insert(allocationRuns)
        .values({ kind: 'RELOCATION', status: 'QUEUED', cancelledCentreId: centre.id, createdAt: rt.clock.now() })
        .returning();
      await enqueueJobs(tx, [{ queue: Queues.allocation, type: 'allocation.run', payload: { runId: created.id }, priority: 9 }]);
      return created;
    });
    res.status(202).json(run);
  });

  /** All seats, paged by applicant ID (controller; used by centres' attendance export). */
  app.get('/seats', async (req, res) => {
    requireRole(req, 'controller');
    const after = String(req.query.after ?? '');
    const list = await rt.db.select().from(seats).where(sql`${seats.applicantId} > ${after}`).orderBy(seats.applicantId).limit(Math.min(Number(req.query.limit ?? 5000), 5000));
    const centreCodes = new Map((await rt.db.select({ id: centres.id, code: centres.code }).from(centres)).map((c) => [c.id, c.code]));
    res.json(list.map((s) => ({ ...s, centreCode: centreCodes.get(s.centreId) })));
  });

  app.get('/seats/:applicantId', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'controller', 'helpdesk');
    const [seat] = await rt.db.select().from(seats).where(eq(seats.applicantId, req.params.applicantId));
    res.json(seat ?? null);
  });

  app.post('/admit-cards/generate', async (req, res) => {
    requireRole(req, 'controller');
    res.status(202).json({ queued: await queueBulkGeneration(rt.db, rt.clock) });
  });

  app.get('/admit-cards/progress', async (req, res) => {
    requireRole(req, 'controller', 'helpdesk');
    const counts = await rows(rt.db, sql`select status, count(*)::int as n from admit_cards group by status`);
    const duplicates = await rows(rt.db, sql`
      select applicant_id from admit_cards where status in ('PENDING', 'READY') group by applicant_id having count(*) > 1`);
    const seatedWithoutCard = await rows<{ n: number }>(rt.db, sql`
      select count(*)::int as n from seats s where not exists
        (select 1 from admit_cards ac where ac.applicant_id = s.applicant_id and ac.status in ('PENDING', 'READY'))`);
    const staleCards = await rows<{ n: number }>(rt.db, sql`
      select count(*)::int as n from admit_cards ac join seats s on s.applicant_id = ac.applicant_id
      where ac.status in ('PENDING', 'READY') and (ac.centre_id <> s.centre_id or ac.shift <> s.shift or ac.seat_no <> s.seat_no)`);
    res.json({ counts, duplicateValidCards: duplicates.length, seatedWithoutCard: seatedWithoutCard[0].n, cardsNotMatchingSeat: staleCards[0].n });
  });

  app.get('/admit-cards/history/:applicantId', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'controller', 'helpdesk');
    res.json(await rt.db.select().from(admitCards).where(eq(admitCards.applicantId, req.params.applicantId)).orderBy(admitCards.version));
  });

  /** Scenario runner: make a worker crash itself after N more cards (or jobs). */
  app.post('/admin/chaos', async (req, res) => {
    requireRole(req, 'controller');
    const body = z
      .object({ worker: z.enum(['admit-cards', 'allocation']), crashAfter: z.number().int().min(0).optional(), slowMsPerJob: z.number().int().min(0).optional() })
      .parse(req.body);
    if (body.crashAfter !== undefined) await rt.redis.set(CHAOS_KEY(body.worker), String(body.crashAfter));
    if (body.slowMsPerJob !== undefined) await rt.redis.set(`${CHAOS_KEY(body.worker)}:slow-ms`, String(body.slowMsPerJob));
    res.json({ ok: true });
  });

  /** How many times each worker has crashed on purpose (the runner uses this as proof). */
  app.get('/admin/chaos', async (req, res) => {
    requireRole(req, 'controller');
    res.json({
      'admit-cards': Number((await rt.redis.get(`${CHAOS_KEY('admit-cards')}:crashes`)) ?? 0),
      allocation: Number((await rt.redis.get(`${CHAOS_KEY('allocation')}:crashes`)) ?? 0),
    });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await rt.redis.del(CHAOS_KEY('admit-cards'), `${CHAOS_KEY('admit-cards')}:slow-ms`, `${CHAOS_KEY('admit-cards')}:crashes`, `${CHAOS_KEY('allocation')}:crashes`);
    await resetTables(rt, ['candidates', 'centres', 'slots', 'allocation_runs', 'seats', 'seat_changes', 'admit_cards']);
    res.json({ ok: true });
  });
}
