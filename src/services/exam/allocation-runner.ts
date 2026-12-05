// Runs one allocation job: a full allocation or a relocation after a centre
// cancels. The heavy work is the pure allocate()/relocate(); this file loads the
// input, and writes the result in ONE transaction, so a crash leaves nothing half-done.
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Events } from '../../contracts/events';
import type { Clock } from '../../lib/clock';
import { rows, type Db, type Tx } from '../../lib/db';
import { log } from '../../lib/logger';
import { publishEvent } from '../../lib/outbox';
import { allocate, relocate, type AllocationApplicant, type Assignment, type Slot } from './allocation';
import { supersedeCards } from './admit-cards';
import { allocationRuns, candidates, centres, seatChanges, seats, slots } from './schema';

export async function loadInput(db: Db | Tx): Promise<{ applicants: AllocationApplicant[]; slots: Slot[]; inputHash: string }> {
  const people = await db.select().from(candidates).where(eq(candidates.feeSettled, true)).orderBy(candidates.applicantId);
  const centreRows = await db.select().from(centres).where(eq(centres.status, 'ACTIVE')).orderBy(centres.code);
  const slotRows = await db.select().from(slots);
  const centreById = new Map(centreRows.map((c) => [c.id, c]));
  const allSlots: Slot[] = slotRows
    .filter((s) => centreById.has(s.centreId))
    .map((s) => {
      const c = centreById.get(s.centreId)!;
      return { centreId: c.id, centreCode: c.code, district: c.district, shift: s.shift, capacity: s.capacity, groundFloorSeats: c.groundFloorSeats, scribeSeats: c.scribeSeats };
    })
    .sort((a, b) => (a.centreCode === b.centreCode ? a.shift - b.shift : a.centreCode < b.centreCode ? -1 : 1));
  const applicants = people.map((p) => ({
    applicantId: p.applicantId,
    rollNo: p.rollNo,
    appliedAt: p.appliedAt,
    districtPrefs: p.districtPrefs,
    needsGroundFloor: p.needsGroundFloor,
    needsScribe: p.needsScribe,
  }));
  const hash = createHash('sha256');
  for (const a of applicants) hash.update(JSON.stringify(a));
  for (const s of allSlots) hash.update(JSON.stringify(s));
  return { applicants, slots: allSlots, inputHash: hash.digest('hex') };
}

async function insertSeats(tx: Tx, runId: string, assignments: Assignment[]): Promise<void> {
  for (let i = 0; i < assignments.length; i += 5000) {
    await tx.insert(seats).values(
      assignments.slice(i, i + 5000).map((a) => ({
        applicantId: a.applicantId,
        rollNo: a.rollNo,
        runId,
        centreId: a.centreId,
        shift: a.shift,
        seatNo: a.seatNo,
        groundFloor: a.groundFloor,
        preferenceRank: a.preferenceRank,
      })),
    );
  }
}

/** Recounts every slot from the seats table. The CHECK constraint rejects any overfill. */
async function recountSlots(tx: Tx): Promise<void> {
  await tx.execute(sql`
    update slots set allocated = coalesce(c.n, 0)
    from (select centre_id, shift, count(*)::int as n from seats group by centre_id, shift) c
    where slots.centre_id = c.centre_id and slots.shift = c.shift`);
  await tx.execute(sql`
    update slots set allocated = 0
    where not exists (select 1 from seats s where s.centre_id = slots.centre_id and s.shift = slots.shift)`);
}

export async function runAllocation(db: Db, clock: Clock, runId: string): Promise<void> {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
  if (!run || run.status === 'COMMITTED' || run.status === 'DRY_RUN_DONE' || run.status === 'FAILED') return;
  await db.update(allocationRuns).set({ status: 'RUNNING' }).where(eq(allocationRuns.id, runId));

  if (run.kind === 'FULL') await runFull(db, clock, run.id, run.dryRun);
  else await runRelocation(db, clock, run.id, run.cancelledCentreId!);
}

async function runFull(db: Db, clock: Clock, runId: string, dryRun: boolean): Promise<void> {
  const input = await loadInput(db);
  const started = Date.now();
  const result = allocate(input.applicants, input.slots);
  log.info({ runId, applicants: input.applicants.length, ms: Date.now() - started }, 'allocation computed');

  if (dryRun) {
    await db
      .update(allocationRuns)
      .set({ status: 'DRY_RUN_DONE', inputHash: input.inputHash, outputHash: result.outputHash, allocated: result.assignments.length, unallocated: result.unallocated.length, finishedAt: clock.now() })
      .where(eq(allocationRuns.id, runId));
    return;
  }

  await db.transaction(async (tx) => {
    // A full run replaces the previous one, but only before any admit card exists.
    const cards = await rows<{ n: number }>(tx, sql`select count(*)::int as n from admit_cards`);
    if (cards[0].n > 0) {
      await tx
        .update(allocationRuns)
        .set({ status: 'FAILED', error: 'Admit cards already issued; use centre cancellation (relocation) instead', finishedAt: clock.now() })
        .where(eq(allocationRuns.id, runId));
      return;
    }
    await tx.delete(seats);
    await insertSeats(tx, runId, result.assignments);
    await recountSlots(tx);
    await tx
      .update(allocationRuns)
      .set({ status: 'COMMITTED', inputHash: input.inputHash, outputHash: result.outputHash, allocated: result.assignments.length, unallocated: result.unallocated.length, finishedAt: clock.now() })
      .where(eq(allocationRuns.id, runId));
    await publishEvent(tx, {
      type: Events.AllocationCommitted,
      payload: { runId, outputHash: result.outputHash, allocated: result.assignments.length, unallocated: result.unallocated.length },
    });
  });
}

async function runRelocation(db: Db, clock: Clock, runId: string, cancelledCentreId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // Lock the seats table so nothing else changes seats while we move people.
    await tx.execute(sql`lock table seats in exclusive mode`);
    const people = await tx.select().from(candidates).where(eq(candidates.feeSettled, true));
    const applicants = people.map((p) => ({
      applicantId: p.applicantId,
      rollNo: p.rollNo,
      appliedAt: p.appliedAt,
      districtPrefs: p.districtPrefs,
      needsGroundFloor: p.needsGroundFloor,
      needsScribe: p.needsScribe,
    }));
    const { slots: openSlots } = await loadInput(tx);
    const currentRows = await tx.select().from(seats);
    const centreById = new Map((await tx.select().from(centres)).map((c) => [c.id, c]));
    const current: Assignment[] = currentRows.map((s) => ({
      applicantId: s.applicantId,
      rollNo: s.rollNo,
      centreId: s.centreId,
      centreCode: centreById.get(s.centreId)!.code,
      district: centreById.get(s.centreId)!.district,
      shift: s.shift,
      seatNo: s.seatNo,
      groundFloor: s.groundFloor,
      preferenceRank: s.preferenceRank,
    }));
    const result = relocate(current, applicants, openSlots, cancelledCentreId);
    const before = new Map(current.map((a) => [a.applicantId, a]));
    const movedIds = result.moved.map((m) => m.applicantId);
    const leaving = current.filter((a) => a.centreId === cancelledCentreId).map((a) => a.applicantId);

    if (leaving.length > 0) await tx.delete(seats).where(inArray(seats.applicantId, leaving));
    await insertSeats(tx, runId, result.moved);
    await recountSlots(tx);
    if (result.moved.length > 0) {
      await tx.insert(seatChanges).values(
        result.moved.map((m) => {
          const old = before.get(m.applicantId)!;
          return {
            applicantId: m.applicantId,
            runId,
            fromSlot: `${old.centreCode}/${old.shift}/${old.seatNo}`,
            toSlot: `${m.centreCode}/${m.shift}/${m.seatNo}`,
            reason: `centre ${old.centreCode} cancelled`,
            at: clock.now(),
          };
        }),
      );
    }
    // Every moved candidate gets a new card; the old one becomes invalid at once.
    await supersedeCards(tx, clock, movedIds, `Centre ${centreById.get(cancelledCentreId)?.code} cancelled`, 9);
    await tx
      .update(allocationRuns)
      .set({ status: 'COMMITTED', outputHash: result.outputHash, allocated: result.assignments.length, unallocated: result.unallocated.length, moved: result.moved.length, finishedAt: clock.now() })
      .where(and(eq(allocationRuns.id, runId)));
    await publishEvent(tx, {
      type: Events.AllocationCommitted,
      payload: { runId, outputHash: result.outputHash, allocated: result.assignments.length, unallocated: result.unallocated.length },
    });
    if (result.unallocated.length > 0) {
      await publishEvent(tx, {
        type: Events.OpsAlert,
        payload: { severity: 'critical', source: 'exam', message: `${result.unallocated.length} candidates could not be relocated`, ref: runId },
      });
    }
  });
}
