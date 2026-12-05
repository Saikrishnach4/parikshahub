// The result pipeline: readiness gate -> normalisation version -> result revision.
// Each step is a job on the scoring.pipeline queue, so a failed step is retried
// with back-off and, if it keeps failing, lands in the DLQ with an alert; nothing
// downstream runs until it succeeds.
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Events, type ResultRevisionStagedV1, type SelectionChangedV1 } from '../../contracts/events';
import type { Clock } from '../../lib/clock';
import { rows, type Db, type Tx } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { log } from '../../lib/logger';
import { publishEvents } from '../../lib/outbox';
import type { ObjectStore } from '../../lib/s3';
import { latestKey } from './keys';
import { explainChange } from './marking';
import { rankAndSelect, type MeritInput } from './merit';
import { computeParams, normalise, type NormalisationParams } from './normalisation';
import { answerKeys, meritEntries, normalisationVersions, normalisedMarks, resultRevisions, sheets } from './schema';

export const SHIFTS = [1, 2, 3];
export const FORMULA = 'normalised = round2((raw - shiftMean) / shiftSD * overallSD + overallMean); population SD; SD 0 -> overallMean';

export interface Readiness {
  ready: boolean;
  blockers: string[];
  finalKeyIds: Record<string, string>;
}

/** Invariant 6 as code: every released sheet of every shift is scored against that shift's final key. */
export async function readiness(db: Db | Tx): Promise<Readiness> {
  const blockers: string[] = [];
  const finalKeyIds: Record<string, string> = {};
  for (const shift of SHIFTS) {
    const [closure] = await rows<{ sheet_count: number; manifest_hash: string }>(db, sql`select * from shift_closures where shift = ${shift}`);
    const ids = await rows<{ sheet_id: string }>(db, sql`select sheet_id from sheets where shift = ${shift} and not withdrawn order by sheet_id`);
    const hash = createHash('sha256').update(ids.map((r) => r.sheet_id).join('\n')).digest('hex');
    if (!closure) blockers.push(`shift ${shift}: scanning not closed`);
    else if (closure.sheet_count !== ids.length || closure.manifest_hash !== hash) {
      blockers.push(`shift ${shift}: have ${ids.length} sheets, scanning closed with ${closure.sheet_count} (waiting for events or re-close)`);
    }
    const latest = await latestKey(db, shift);
    if (!latest || latest.stage !== 'FINAL') {
      blockers.push(`shift ${shift}: no final answer key`);
      continue;
    }
    finalKeyIds[String(shift)] = latest.id;
    const [unscored] = await rows<{ n: number }>(
      db,
      sql`select count(*)::int as n from sheets s where s.shift = ${shift} and not s.withdrawn
          and not exists (select 1 from scores sc where sc.sheet_id = s.sheet_id and sc.key_id = ${latest.id})`,
    );
    if (unscored.n > 0) blockers.push(`shift ${shift}: ${unscored.n} sheets not yet scored against final key v${latest.version}`);
  }
  return { ready: blockers.length === 0, blockers, finalKeyIds };
}

interface ScoredRow {
  sheet_id: string;
  applicant_id: string;
  shift: number;
  key_id: string;
  raw_quarters: number;
}

async function finalScores(db: Db | Tx, keyIds: string[]): Promise<ScoredRow[]> {
  return rows<ScoredRow>(
    db,
    sql`select s.sheet_id, s.applicant_id, s.shift, sc.key_id, sc.raw_quarters
        from sheets s join scores sc on sc.sheet_id = s.sheet_id
        where not s.withdrawn and sc.key_id in (${sql.join(keyIds.map((k) => sql`${k}`), sql`, `)})
        order by s.sheet_id`,
  );
}

export interface NormaliseOptions {
  reason: string;
  /** Scenario 14 only: deliberately shift one shift's mean to produce a wrong version. */
  fault?: { shift: number; meanOffset: number };
}

/** Creates a new normalisation version if the inputs changed (or a fault was asked for). */
export async function normaliseIfReady(db: Db, clock: Clock, opts: NormaliseOptions): Promise<{ created: boolean; version?: number; blockers?: string[] }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4343)`);
    const ready = await readiness(tx);
    if (!ready.ready) return { created: false, blockers: ready.blockers };
    const scored = await finalScores(tx, Object.values(ready.finalKeyIds));
    const inputsHash = createHash('sha256')
      .update(scored.map((r) => `${r.sheet_id}|${r.key_id}|${r.raw_quarters}`).join('\n'))
      .digest('hex');
    const [latest] = await tx.select().from(normalisationVersions).orderBy(desc(normalisationVersions.version)).limit(1);
    if (latest && latest.inputsHash === inputsHash && !opts.fault && !opts.reason.startsWith('manual')) {
      return { created: false, version: latest.version };
    }
    const params: NormalisationParams = computeParams(scored.map((r) => ({ sheetId: r.sheet_id, shift: r.shift, raw: r.raw_quarters / 4 })));
    if (opts.fault) {
      const s = params.shifts.find((x) => x.shift === opts.fault!.shift);
      if (s) s.mean += opts.fault.meanOffset;
    }
    const [version] = await tx
      .insert(normalisationVersions)
      .values({
        version: (latest?.version ?? 0) + 1,
        keyIds: ready.finalKeyIds,
        params,
        formula: FORMULA,
        inputsHash,
        sheetCount: scored.length,
        reason: opts.fault ? `${opts.reason} [FAULT INJECTED: shift ${opts.fault.shift} mean +${opts.fault.meanOffset}]` : opts.reason,
        createdAt: clock.now(),
      })
      .returning();
    for (let i = 0; i < scored.length; i += 5000) {
      await tx.insert(normalisedMarks).values(
        scored.slice(i, i + 5000).map((r) => ({
          normalisationId: version.id,
          sheetId: r.sheet_id,
          applicantId: r.applicant_id,
          shift: r.shift,
          keyId: r.key_id,
          rawQuarters: r.raw_quarters,
          normalised: normalise(r.raw_quarters / 4, r.shift, params),
        })),
      );
    }
    log.info({ version: version.version, sheets: scored.length }, 'normalisation version created');
    return { created: true, version: version.version };
  });
}

interface MeritRow {
  applicant_id: string;
  roll_no: string;
  dob: string;
  department_prefs: string[];
  sheet_id: string;
  shift: number;
  key_id: string;
  raw_quarters: number;
  normalised: number;
  correct: number;
  wrong: number;
  blank: number;
  multiple: number;
  dropped: number;
  image_sha256: string;
}

/**
 * Builds every merit entry for a revision, deterministically, from stored
 * history only: sheets, scores, key versions and the normalisation version.
 * Returns the JSONL snapshot (ordered by rank) and its sha256.
 */
export async function computeEntries(db: Db | Tx, revision: typeof resultRevisions.$inferSelect) {
  const [norm] = await db.select().from(normalisationVersions).where(eq(normalisationVersions.id, revision.normalisationId));
  const people = await rows<MeritRow>(
    db,
    sql`select nm.applicant_id, c.roll_no, c.dob, c.department_prefs, nm.sheet_id, nm.shift, nm.key_id, nm.raw_quarters,
               nm.normalised, sc.correct, sc.wrong, sc.blank, sc.multiple, sc.dropped, s.image_sha256
        from normalised_marks nm
        join candidates c on c.applicant_id = nm.applicant_id
        join scores sc on sc.sheet_id = nm.sheet_id and sc.key_id = nm.key_id
        join sheets s on s.sheet_id = nm.sheet_id
        where nm.normalisation_id = ${norm.id}
        order by nm.applicant_id`,
  );
  const byApplicant = new Map(people.map((p) => [p.applicant_id, p]));
  const inputs: MeritInput[] = people.map((p) => ({
    applicantId: p.applicant_id,
    rollNo: p.roll_no,
    dob: p.dob,
    normalised: p.normalised,
    wrong: p.wrong,
    departmentPrefs: p.department_prefs,
  }));
  const ranked = rankAndSelect(inputs, revision.postsSnapshot);

  const keyIds = [...new Set([...Object.values(norm.keyIds), ...Object.values(revision.provisionalKeyIds)])];
  const keys = new Map((await db.select().from(answerKeys).where(inArray(answerKeys.id, keyIds))).map((k) => [k.id, k]));

  const lines: string[] = [];
  const entries: Array<{ applicantId: string; rollNo: string; rank: number; entry: Record<string, unknown> }> = [];
  for (let i = 0; i < ranked.length; i += 2000) {
    const page = ranked.slice(i, i + 2000);
    const answers = new Map(
      (await db.select({ sheetId: sheets.sheetId, answers: sheets.answers }).from(sheets).where(inArray(sheets.sheetId, page.map((r) => byApplicant.get(r.applicantId)!.sheet_id)))).map((s) => [s.sheetId, s.answers]),
    );
    for (const r of page) {
      const p = byApplicant.get(r.applicantId)!;
      const finalKey = keys.get(p.key_id)!;
      const provisional = keys.get(revision.provisionalKeyIds[String(p.shift)] ?? '');
      const entry = {
        revisionNo: revision.revisionNo,
        rollNo: p.roll_no,
        rank: r.rank,
        shift: p.shift,
        raw: p.raw_quarters / 4,
        normalised: p.normalised,
        correct: p.correct,
        wrong: p.wrong,
        blank: p.blank,
        multiple: p.multiple,
        dropped: p.dropped,
        selectedFor: r.selectedFor,
        changesFromProvisionalKey: provisional ? explainChange(answers.get(p.sheet_id) ?? [], provisional.items, finalKey.items) : [],
        trace: {
          sheetId: p.sheet_id,
          imageSha256: p.image_sha256,
          keyId: finalKey.id,
          keyVersion: finalKey.version,
          provisionalKeyVersion: provisional?.version ?? null,
          normalisationId: norm.id,
          normalisationVersion: norm.version,
        },
      };
      entries.push({ applicantId: r.applicantId, rollNo: p.roll_no, rank: r.rank, entry });
      lines.push(JSON.stringify(entry));
    }
  }
  const snapshot = lines.join('\n') + '\n';
  return { entries, snapshot, sha256: createHash('sha256').update(snapshot).digest('hex'), norm };
}

async function insertEntries(tx: Tx, revisionId: string, entries: Awaited<ReturnType<typeof computeEntries>>['entries']) {
  for (let i = 0; i < entries.length; i += 2000) {
    await tx.insert(meritEntries).values(entries.slice(i, i + 2000).map((e) => ({ revisionId, applicantId: e.applicantId, rollNo: e.rollNo, rank: e.rank, entry: e.entry })));
  }
}

/** Selections per department, from stored merit entries. */
async function selectionsOf(tx: Tx, revisionId: string): Promise<Map<string, Map<string, number>>> {
  const list = await rows<{ roll_no: string; rank: number; dept: string }>(
    tx,
    sql`select roll_no, rank, entry->>'selectedFor' as dept from merit_entries where revision_id = ${revisionId} and entry->>'selectedFor' is not null order by rank`,
  );
  const out = new Map<string, Map<string, number>>();
  for (const s of list) {
    const m = out.get(s.dept) ?? new Map<string, number>();
    m.set(s.roll_no, s.rank);
    out.set(s.dept, m);
  }
  return out;
}

/** Pipeline job: build a staged revision, write its snapshot, announce it. */
export async function buildRevision(db: Db, store: ObjectStore, clock: Clock, revisionId: string): Promise<void> {
  const [revision] = await db.select().from(resultRevisions).where(eq(resultRevisions.id, revisionId));
  if (!revision || revision.status !== 'BUILDING') return;
  const { entries, snapshot, sha256 } = await computeEntries(db, revision);
  const snapshotKey = `results/revision-${revision.revisionNo}-${sha256.slice(0, 12)}.jsonl`;
  await store.put(snapshotKey, snapshot, 'application/x-ndjson');

  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(resultRevisions).where(eq(resultRevisions.id, revisionId)).for('update');
    if (locked.status !== 'BUILDING') return;
    await tx.delete(meritEntries).where(eq(meritEntries.revisionId, revisionId));
    await insertEntries(tx, revisionId, entries);
    await tx.update(resultRevisions).set({ status: 'STAGED', snapshotKey, snapshotSha256: sha256, entryCount: entries.length }).where(eq(resultRevisions.id, revisionId));

    const staged: ResultRevisionStagedV1 = {
      revisionId,
      revisionNo: revision.revisionNo,
      reason: revision.reason,
      publishAt: revision.publishAt.toISOString(),
      normalisationVersionId: revision.normalisationId,
      snapshotKey,
      snapshotSha256: sha256,
      entryCount: entries.length,
    };
    const events: Array<{ type: string; payload: unknown }> = [{ type: Events.ResultRevisionStaged, payload: staged }];

    // Tell each department whose selection list changed (all of them, the first time).
    const [previous] = await tx
      .select()
      .from(resultRevisions)
      .where(and(eq(resultRevisions.status, 'STAGED'), sql`${resultRevisions.revisionNo} < ${revision.revisionNo}`))
      .orderBy(desc(resultRevisions.revisionNo))
      .limit(1);
    const now = await selectionsOf(tx, revisionId);
    const before = previous ? await selectionsOf(tx, previous.id) : new Map<string, Map<string, number>>();
    const departments = [...new Set([...Object.keys(revision.postsSnapshot), ...now.keys(), ...before.keys()])].sort();
    for (const dept of departments) {
      const after = now.get(dept) ?? new Map<string, number>();
      const prior = before.get(dept) ?? new Map<string, number>();
      const added = [...after.keys()].filter((r) => !prior.has(r)).sort();
      const removed = [...prior.keys()].filter((r) => !after.has(r)).sort();
      const rankChanged = [...after.entries()].some(([roll, rank]) => prior.has(roll) && prior.get(roll) !== rank);
      if (previous && added.length === 0 && removed.length === 0 && !rankChanged) continue;
      const payload: SelectionChangedV1 = {
        departmentCode: dept,
        revisionNo: revision.revisionNo,
        publishAt: revision.publishAt.toISOString(),
        reason: revision.reason,
        added,
        removed,
        selected: [...after.entries()].map(([rollNo, rank]) => ({ rollNo, rank })),
      };
      events.push({ type: Events.SelectionChanged, payload });
    }
    await publishEvents(tx, events);
  });
  log.info({ revisionNo: revision.revisionNo, entries: entries.length }, 'result revision staged');
}

/**
 * Scenario 18: rebuild a revision's merit list from history and prove it matches
 * the published snapshot byte for byte.
 */
export async function rebuildRevision(db: Db, revisionNo: number): Promise<{ match: boolean; expected: string; actual: string; entries: number }> {
  const [revision] = await db.select().from(resultRevisions).where(eq(resultRevisions.revisionNo, revisionNo));
  if (!revision || revision.status !== 'STAGED') throw new HttpError(404, 'No staged revision with that number', 'not_found');
  const { entries, sha256 } = await computeEntries(db, revision);
  const match = sha256 === revision.snapshotSha256;
  if (match) {
    await db.transaction(async (tx) => {
      await tx.delete(meritEntries).where(eq(meritEntries.revisionId, revision.id));
      await insertEntries(tx, revision.id, entries);
    });
  }
  return { match, expected: revision.snapshotSha256!, actual: sha256, entries: entries.length };
}
