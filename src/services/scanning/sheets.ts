// The life of an answer sheet: upload, read, review, release to scoring.
import { createHash } from 'node:crypto';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { Events, type MarkedAnswer, type SheetFlaggedV1, type SheetReadV1, type SheetReadV2 } from '../../contracts/events';
import { answersToResponses } from '../../contracts/versions';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import { rows, type Db, type Tx } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { enqueueJobs, publishEvent } from '../../lib/outbox';
import type { ObjectStore } from '../../lib/s3';
import { CorruptSheetError, decodeSheet, sha256 } from './sheet-format';
import { attendance, batchSheets, batches, rolls, sheets, uploads } from './schema';

type Sheet = typeof sheets.$inferSelect;

export function manifestHash(manifest: Array<{ serial: string; sha256: string }>): string {
  const lines = manifest.map((m) => `${m.serial}:${m.sha256}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Registers (or re-opens) a batch. Returns the serials still to upload, so a broken upload can resume. */
export async function openBatch(db: Db, clock: Clock, batchId: string, hubCode: string, manifest: Array<{ serial: string; sha256: string }>) {
  const hash = manifestHash(manifest);
  await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(batches).where(eq(batches.batchId, batchId));
    if (existing && existing.manifestHash !== hash) {
      throw new HttpError(409, 'This batch ID was already used with a different set of sheets', 'batch_conflict');
    }
    if (!existing) {
      await tx.insert(batches).values({ batchId, hubCode, manifestHash: hash, sheetCount: manifest.length, createdAt: clock.now() });
      for (let i = 0; i < manifest.length; i += 1000) {
        await tx.insert(batchSheets).values(manifest.slice(i, i + 1000).map((m) => ({ batchId, serial: m.serial, sha256: m.sha256 })));
      }
    }
  });
  return batchStatus(db, batchId);
}

export async function batchStatus(db: Db, batchId: string) {
  const [batch] = await db.select().from(batches).where(eq(batches.batchId, batchId));
  if (!batch) throw new HttpError(404, 'No such batch', 'not_found');
  const missing = await db
    .select({ serial: batchSheets.serial })
    .from(batchSheets)
    .where(and(eq(batchSheets.batchId, batchId), eq(batchSheets.received, false)));
  return { batchId, hubCode: batch.hubCode, sheetCount: batch.sheetCount, missing: missing.map((m) => m.serial), complete: missing.length === 0 };
}

export type UploadOutcome = 'NEW' | 'DUPLICATE' | 'REPLACED_CORRUPT' | 'CONFLICT';

/**
 * Stores one sheet image. The bytes must match the manifest's hash (a torn
 * upload is refused and simply retried). A serial we already hold is never
 * stored or scored twice.
 */
/**
 * What an upload means, given the sheet we already hold for that serial (if any):
 *  NEW               first time we see this serial
 *  DUPLICATE         same bytes again: nothing to do
 *  REPLACED_CORRUPT  a fresh scan of a sheet whose first image could not be read
 *  CONFLICT          a different picture of a sheet we already read: keep the first, record it
 */
export function classifyUpload(existing: { sha256: string; readState: string } | undefined, digest: string): UploadOutcome {
  if (!existing) return 'NEW';
  if (existing.sha256 === digest) return 'DUPLICATE';
  if (existing.readState === 'CORRUPT') return 'REPLACED_CORRUPT';
  return 'CONFLICT';
}

export async function acceptUpload(db: Db, store: ObjectStore, clock: Clock, batchId: string, serial: string, image: Buffer): Promise<UploadOutcome> {
  const [expected] = await db.select().from(batchSheets).where(and(eq(batchSheets.batchId, batchId), eq(batchSheets.serial, serial)));
  if (!expected) throw new HttpError(404, 'Sheet is not in this batch manifest', 'not_in_manifest');
  const digest = sha256(image);
  if (digest !== expected.sha256) throw new HttpError(422, 'Upload incomplete or damaged (hash mismatch); send it again', 'hash_mismatch');

  // Content-addressed key: storing the same bytes twice is harmless.
  const imageKey = `sheets/${serial}/${digest}`;
  await store.put(imageKey, image, 'application/octet-stream');

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serial}))`);
    const [existing] = await tx.select().from(sheets).where(eq(sheets.serial, serial));
    const outcome = classifyUpload(existing, digest);
    if (outcome === 'NEW') {
      const [created] = await tx
        .insert(sheets)
        .values({ serial, sha256: digest, imageKey, firstBatchId: batchId, readState: 'UPLOADED', uploadedAt: clock.now() })
        .returning();
      await enqueueJobs(tx, [{ queue: Queues.ingest, type: 'sheet.ingest', payload: { sheetId: created.id } }]);
    } else if (outcome === 'REPLACED_CORRUPT') {
      await tx.update(sheets).set({ sha256: digest, imageKey, readState: 'UPLOADED', detail: 'rescanned after corrupt image' }).where(eq(sheets.id, existing!.id));
      await enqueueJobs(tx, [{ queue: Queues.ingest, type: 'sheet.ingest', payload: { sheetId: existing!.id } }]);
    }
    await tx.insert(uploads).values({ batchId, serial, sha256: digest, outcome, at: clock.now() });
    await tx.update(batchSheets).set({ received: true }).where(and(eq(batchSheets.batchId, batchId), eq(batchSheets.serial, serial)));
    return outcome;
  });
}

/** Producer side of event versioning: SHEET_READ_VERSION picks the shape this build publishes. */
function sheetReadEvent(sheet: Sheet, applicantId: string) {
  const version = Number(process.env.SHEET_READ_VERSION ?? 2);
  const base = {
    sheetId: sheet.id,
    serial: sheet.serial,
    applicantId,
    rollNo: sheet.rollNo!,
    shift: sheet.shift!,
    imageKey: sheet.imageKey,
    imageSha256: sheet.sha256,
    readMethod: sheet.readMethod!,
  };
  if (version === 1) {
    const payload: SheetReadV1 = { ...base, responses: answersToResponses(sheet.answers!) };
    return { type: Events.SheetRead, version: 1, payload };
  }
  const payload: SheetReadV2 = { ...base, answers: sheet.answers! };
  return { type: Events.SheetRead, version: 2, payload };
}

async function flag(tx: Tx, sheet: Sheet, reason: SheetFlaggedV1['reason'], detail: string, withdrawn = false) {
  const payload: SheetFlaggedV1 = { sheetId: sheet.id, serial: sheet.serial, rollNo: sheet.rollNo, shift: sheet.shift, reason, detail, withdrawn };
  await publishEvent(tx, { type: Events.SheetFlagged, payload });
}

/**
 * Decides whether a READ sheet goes to scoring, using attendance.
 * Called after reading, after review, and whenever attendance changes.
 */
export async function evaluateRelease(tx: Tx, sheetId: string): Promise<void> {
  const [sheet] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
  if (!sheet || sheet.readState !== 'READ') return;
  const [roll] = await tx.select().from(rolls).where(eq(rolls.rollNo, sheet.rollNo!));
  if (!roll) {
    if (sheet.release !== 'HELD_UNKNOWN_ROLL') {
      await tx.update(sheets).set({ release: 'HELD_UNKNOWN_ROLL' }).where(eq(sheets.id, sheet.id));
      await flag(tx, sheet, 'UNKNOWN_ROLL', `roll ${sheet.rollNo} is not a registered candidate`);
    }
    return;
  }
  const [mark] = await tx.select().from(attendance).where(and(eq(attendance.rollNo, sheet.rollNo!), eq(attendance.shift, sheet.shift!)));
  if (!mark) {
    await tx.update(sheets).set({ release: 'HELD_NO_ATTENDANCE' }).where(eq(sheets.id, sheet.id));
    return;
  }
  if (mark.status === 'ABSENT') {
    if (sheet.release === 'HELD_ABSENT') return;
    const wasReleased = sheet.release === 'RELEASED';
    await tx.update(sheets).set({ release: 'HELD_ABSENT' }).where(eq(sheets.id, sheet.id));
    await flag(tx, sheet, 'ABSENT', 'candidate marked absent; sheet flagged, not scored', wasReleased);
    return;
  }
  if (sheet.release === 'RELEASED') return;
  await tx.update(sheets).set({ release: 'RELEASED' }).where(eq(sheets.id, sheet.id));
  await publishEvent(tx, sheetReadEvent(sheet, roll.applicantId));
}

/** Marks a sheet READ unless another sheet already holds this roll and shift. */
async function markRead(tx: Tx, sheet: Sheet, rollNo: string, shift: number, answers: MarkedAnswer[], method: 'MACHINE' | 'HUMAN', clock: Clock) {
  const [other] = await tx
    .select()
    .from(sheets)
    .where(and(eq(sheets.rollNo, rollNo), eq(sheets.shift, shift), eq(sheets.readState, 'READ'), ne(sheets.id, sheet.id)));
  if (other) {
    await tx.update(sheets).set({ readState: 'DUPLICATE_CONFLICT', rollNo, shift, answers, detail: `roll ${rollNo} already has sheet ${other.serial}` }).where(eq(sheets.id, sheet.id));
    await flag(tx, { ...sheet, rollNo, shift }, 'DUPLICATE_CONFLICT', `second sheet for roll ${rollNo} shift ${shift}`);
    return;
  }
  await tx.update(sheets).set({ readState: 'READ', rollNo, shift, answers, readMethod: method, readAt: clock.now() }).where(eq(sheets.id, sheet.id));
  await evaluateRelease(tx, sheet.id);
}

export interface IngestDeps {
  db: Db;
  store: ObjectStore;
  clock: Clock;
}

/**
 * The ingest worker's job. A corrupt image is recorded and flagged (with an
 * alert) and the job ends normally, so it never blocks the queue behind it.
 * Storage errors throw and are retried with back-off.
 */
export async function ingestSheet(deps: IngestDeps, sheetId: string): Promise<void> {
  const [sheet] = await deps.db.select().from(sheets).where(eq(sheets.id, sheetId));
  if (!sheet || sheet.readState !== 'UPLOADED') return; // already read: duplicate job
  const image = await deps.store.get(sheet.imageKey);
  await deps.db.transaction(async (tx) => {
    const [current] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
    if (current.readState !== 'UPLOADED') return;
    try {
      const read = decodeSheet(image);
      if (read.header.serial !== current.serial) throw new CorruptSheetError(`image says serial ${read.header.serial}`);
      if (read.ambiguous.length > 0) {
        await tx
          .update(sheets)
          .set({ readState: 'NEEDS_REVIEW', rollNo: read.header.rollNo, shift: read.header.shift, answers: read.answers, ambiguous: read.ambiguous })
          .where(eq(sheets.id, sheetId));
        await flag(tx, { ...current, rollNo: read.header.rollNo, shift: read.header.shift }, 'UNREADABLE', `faint marks on questions ${read.ambiguous.join(', ')}`);
        return;
      }
      await markRead(tx, current, read.header.rollNo, read.header.shift, read.answers, 'MACHINE', deps.clock);
    } catch (err) {
      if (!(err instanceof CorruptSheetError)) throw err;
      await tx.update(sheets).set({ readState: 'CORRUPT', detail: err.message }).where(eq(sheets.id, sheetId));
      await flag(tx, current, 'CORRUPT', err.message);
      await publishEvent(tx, {
        type: Events.OpsAlert,
        payload: { severity: 'warning', source: 'scanning', message: `Corrupt sheet image ${current.serial}: ${err.message}. Rescan or review it.`, ref: current.serial },
      });
    }
  });
}

/** A person enters what the sheet says. Roll and shift are needed when the image was corrupt. */
export async function reviewSheet(db: Db, clock: Clock, sheetId: string, input: { answers: MarkedAnswer[]; rollNo?: string; shift?: number }) {
  await db.transaction(async (tx) => {
    const [sheet] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
    if (!sheet) throw new HttpError(404, 'No such sheet', 'not_found');
    if (!['NEEDS_REVIEW', 'CORRUPT'].includes(sheet.readState)) throw new HttpError(409, `Sheet is ${sheet.readState}`, 'not_reviewable');
    const rollNo = input.rollNo ?? sheet.rollNo;
    const shift = input.shift ?? sheet.shift;
    if (!rollNo || !shift) throw new HttpError(400, 'Roll number and shift are required for this sheet', 'missing_identity');
    await markRead(tx, sheet, rollNo, shift, input.answers, 'HUMAN', clock);
  });
}

export async function voidSheet(db: Db, sheetId: string, reason: string) {
  const updated = await db
    .update(sheets)
    .set({ readState: 'VOID', detail: reason })
    .where(and(eq(sheets.id, sheetId), inArray(sheets.readState, ['DUPLICATE_CONFLICT', 'CORRUPT', 'NEEDS_REVIEW'])))
    .returning();
  if (updated.length === 0) throw new HttpError(409, 'Only conflicting or unreadable sheets can be voided', 'not_voidable');
}

export interface AttendanceRecord {
  rollNo: string;
  shift: number;
  status: 'PRESENT' | 'ABSENT';
  recordedAt: string;
}

/**
 * Attendance can arrive late and out of order. The newest record by the time
 * the centre recorded it wins; an older record arriving later changes nothing.
 */
export async function recordAttendance(db: Db, clock: Clock, centreCode: string, records: AttendanceRecord[]): Promise<{ applied: number; ignoredOlder: number }> {
  let applied = 0;
  for (const r of records) {
    await db.transaction(async (tx) => {
      const result = await tx.execute(sql`
        insert into attendance (roll_no, shift, status, centre_code, recorded_at, received_at)
        values (${r.rollNo}, ${r.shift}, ${r.status}, ${centreCode}, ${r.recordedAt}, ${clock.now().toISOString()})
        on conflict (roll_no, shift) do update
          set status = excluded.status, centre_code = excluded.centre_code, recorded_at = excluded.recorded_at, received_at = excluded.received_at
          where attendance.recorded_at < excluded.recorded_at
        returning roll_no`);
      if (result.rows.length === 0) return;
      applied += 1;
      const affected = await tx
        .select({ id: sheets.id })
        .from(sheets)
        .where(and(eq(sheets.rollNo, r.rollNo), eq(sheets.shift, r.shift), eq(sheets.readState, 'READ')));
      for (const s of affected) await evaluateRelease(tx, s.id);
    });
  }
  return { applied, ignoredOlder: records.length - applied };
}

/** What still blocks closing a shift. Empty lists mean scanning for the shift is complete. */
export async function shiftBlockers(db: Db, shift: number) {
  const open = await rows<{ read_state: string; release: string; n: number }>(
    db,
    sql`select read_state, release, count(*)::int as n from sheets
        where (shift = ${shift} or shift is null)
          and (read_state in ('UPLOADED', 'NEEDS_REVIEW', 'CORRUPT', 'DUPLICATE_CONFLICT')
               or (read_state = 'READ' and release in ('HELD_NO_ATTENDANCE', 'HELD_UNKNOWN_ROLL', 'NONE')))
        group by read_state, release`,
  );
  const missing = await rows<{ roll_no: string }>(
    db,
    sql`select a.roll_no from attendance a
        where a.shift = ${shift} and a.status = 'PRESENT'
          and not exists (select 1 from sheets s where s.roll_no = a.roll_no and s.shift = a.shift and s.read_state = 'READ')
        limit 100`,
  );
  return { open, presentWithoutSheet: missing.map((m) => m.roll_no) };
}

export async function releasedManifest(db: Db | Tx, shift: number): Promise<{ count: number; hash: string }> {
  const ids = await rows<{ id: string }>(db, sql`select id from sheets where shift = ${shift} and read_state = 'READ' and release = 'RELEASED' order by id`);
  return { count: ids.length, hash: createHash('sha256').update(ids.map((r) => r.id).join('\n')).digest('hex') };
}
