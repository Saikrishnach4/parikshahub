import { and, eq, inArray, sql } from 'drizzle-orm';
import express, { type Express } from 'express';
import { z } from 'zod';
import { Events } from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import { config } from '../../lib/config';
import { resetTables } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { requireRole } from '../../lib/http';
import { publishEvent } from '../../lib/outbox';
import type { Runtime } from '../../lib/runtime';
import { shiftClosures, sheets } from './schema';
import { acceptUpload, batchStatus, openBatch, recordAttendance, releasedManifest, reviewSheet, shiftBlockers, voidSheet } from './sheets';

const answersSchema = z.array(z.object({ q: z.number().int().positive(), marked: z.array(z.string()) }));

export function registerRoutes(app: Express, rt: Runtime): void {
  /** Step 1 of an upload: the hub sends the manifest. The reply lists what is still missing. */
  app.post('/batches', async (req, res) => {
    const who = requireRole(req, 'hub', 'controller');
    const body = z
      .object({ batchId: z.string().min(1), sheets: z.array(z.object({ serial: z.string().min(1), sha256: z.string().length(64) })).min(1).max(20000) })
      .parse(req.body);
    res.json(await openBatch(rt.db, rt.clock, body.batchId, who.hubCode ?? who.userId, body.sheets));
  });

  app.get('/batches/:batchId', async (req, res) => {
    requireRole(req, 'hub', 'controller');
    res.json(await batchStatus(rt.db, req.params.batchId));
  });

  /** Step 2: one PUT per sheet image. Safe to repeat. */
  app.put('/batches/:batchId/sheets/:serial', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
    requireRole(req, 'hub', 'controller');
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, 'Send the image bytes as the body', 'empty_body');
    const outcome = await acceptUpload(rt.db, rt.store, rt.clock, req.params.batchId, req.params.serial, req.body);
    res.json({ serial: req.params.serial, outcome });
  });

  app.post('/attendance', async (req, res) => {
    requireRole(req, 'hub', 'controller');
    const body = z
      .object({
        centreCode: z.string(),
        records: z.array(z.object({ rollNo: z.string(), shift: z.number().int().min(1).max(3), status: z.enum(['PRESENT', 'ABSENT']), recordedAt: z.string() })).max(5000),
      })
      .parse(req.body);
    res.json(await recordAttendance(rt.db, rt.clock, body.centreCode, body.records));
  });

  app.get('/review', async (req, res) => {
    requireRole(req, 'reviewer', 'controller');
    const list = await rt.db
      .select()
      .from(sheets)
      .where(inArray(sheets.readState, ['NEEDS_REVIEW', 'CORRUPT', 'DUPLICATE_CONFLICT']))
      .orderBy(sheets.uploadedAt)
      .limit(Number(req.query.limit ?? 50));
    const withImages = await Promise.all(list.map(async (s) => ({ ...s, imageUrl: await rt.store.downloadUrl(s.imageKey) })));
    res.json(withImages);
  });

  app.post('/review/:sheetId', async (req, res) => {
    requireRole(req, 'reviewer');
    const body = z.object({ answers: answersSchema, rollNo: z.string().optional(), shift: z.number().int().optional() }).parse(req.body);
    await reviewSheet(rt.db, rt.clock, req.params.sheetId, body);
    res.json({ ok: true });
  });

  app.post('/review/:sheetId/void', async (req, res) => {
    requireRole(req, 'reviewer', 'controller');
    await voidSheet(rt.db, req.params.sheetId, z.string().min(3).parse(req.body?.reason));
    res.json({ ok: true });
  });

  app.get('/shifts/:shift/status', async (req, res) => {
    requireRole(req, 'controller', 'reviewer');
    const shift = Number(req.params.shift);
    const [closure] = await rt.db.select().from(shiftClosures).where(eq(shiftClosures.shift, shift));
    res.json({ shift, closure: closure ?? null, ...(await shiftBlockers(rt.db, shift)), released: await releasedManifest(rt.db, shift) });
  });

  /**
   * Closes scanning for a shift: every sheet is read and released, or decided.
   * Scoring will not publish until it holds exactly this manifest (invariant 6).
   */
  app.post('/shifts/:shift/close', async (req, res) => {
    const who = requireRole(req, 'controller');
    const shift = Number(req.params.shift);
    const force = Boolean(req.body?.force);
    const blockers = await shiftBlockers(rt.db, shift);
    if (blockers.open.length > 0) throw new HttpError(409, `Sheets still open: ${JSON.stringify(blockers.open)}`, 'sheets_open');
    if (blockers.presentWithoutSheet.length > 0 && !force) {
      throw new HttpError(409, `Present candidates with no sheet: ${blockers.presentWithoutSheet.slice(0, 10).join(', ')}`, 'sheets_missing');
    }
    const manifest = await rt.db.transaction(async (tx) => {
      const m = await releasedManifest(tx, shift);
      await tx
        .insert(shiftClosures)
        .values({ shift, sheetCount: m.count, manifestHash: m.hash, closedAt: rt.clock.now(), closedBy: who.userId, note: force ? 'forced with missing sheets' : null })
        .onConflictDoUpdate({ target: shiftClosures.shift, set: { sheetCount: m.count, manifestHash: m.hash, closedAt: rt.clock.now(), closedBy: who.userId } });
      await publishEvent(tx, { type: Events.ShiftScanClosed, payload: { shift, sheetCount: m.count, manifestHash: m.hash } });
      return m;
    });
    res.json({ shift, ...manifest });
  });

  /** Invariant 4 check: no sheet lost, no serial twice, nothing released twice for a roll and shift. */
  app.get('/admin/check', async (req, res) => {
    requireRole(req, 'controller');
    const [counts] = await rows<Record<string, number>>(rt.db, sql`
      select
        (select count(*) from batch_sheets)::int as manifest_entries,
        (select count(distinct serial) from batch_sheets)::int as distinct_serials_in_manifests,
        (select count(*) from batch_sheets where received)::int as received_entries,
        (select count(*) from sheets)::int as sheets,
        (select count(*) from uploads)::int as uploads,
        (select count(*) from uploads where outcome = 'DUPLICATE')::int as duplicate_uploads,
        (select count(*) from sheets where read_state = 'READ' and release = 'RELEASED')::int as released`);
    const lost = await rows(rt.db, sql`
      select distinct bs.serial from batch_sheets bs where bs.received and not exists (select 1 from sheets s where s.serial = bs.serial) limit 20`);
    const doubleReleased = await rows(rt.db, sql`
      select roll_no, shift, count(*)::int as n from sheets where release = 'RELEASED' group by roll_no, shift having count(*) > 1`);
    const states = await rows(rt.db, sql`select read_state, release, count(*)::int as n from sheets group by read_state, release order by 1, 2`);
    res.json({ ...counts, lostSerials: lost, doubleReleased, states });
  });

  app.get('/sheets/:serial', async (req, res) => {
    requireRole(req, 'controller', 'reviewer');
    const [s] = await rt.db.select().from(sheets).where(and(eq(sheets.serial, req.params.serial)));
    if (!s) throw new HttpError(404, 'No such sheet', 'not_found');
    res.json(s);
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await resetTables(rt, ['rolls', 'batches', 'batch_sheets', 'sheets', 'uploads', 'attendance', 'shift_closures'], ['scanning.events', Queues.ingest]);
    res.json({ ok: true });
  });
}
