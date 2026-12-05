// The scoring worker's work: score sheets against a key, idempotently.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import { rows, type Db, type Tx } from '../../lib/db';
import { log } from '../../lib/logger';
import { enqueueJobs } from '../../lib/outbox';
import { scoreSheet } from './marking';
import { answerKeys, scores, scoringChunks, scoringRuns, sheets } from './schema';

/** Scores the given sheets against one key. Already-scored pairs are skipped by the primary key. */
export async function scoreSheets(tx: Tx | Db, clock: Clock, keyId: string, sheetIds: string[]): Promise<number> {
  if (sheetIds.length === 0) return 0;
  const [key] = await tx.select().from(answerKeys).where(eq(answerKeys.id, keyId));
  const list = await tx.select().from(sheets).where(inArray(sheets.sheetId, sheetIds));
  const values = list.map((s) => {
    const result = scoreSheet(s.answers, key.items);
    return {
      sheetId: s.sheetId,
      keyId,
      rawQuarters: Math.round(result.raw * 4),
      correct: result.correct,
      wrong: result.wrong,
      blank: result.blank,
      multiple: result.multiple,
      dropped: result.dropped,
      scoredAt: clock.now(),
    };
  });
  if (values.length === 0) return 0;
  const inserted = await tx.insert(scores).values(values).onConflictDoNothing().returning({ sheetId: scores.sheetId });
  return inserted.length;
}

export interface ChunkDeps {
  db: Db;
  clock: Clock;
  /** Lets the scenario runner crash the worker after some sheets are scored. */
  afterPartial?: () => Promise<void>;
}

/**
 * Scores one chunk. Scores are written in small slices (so a crash really does
 * leave a half-done chunk), then the chunk is marked DONE. A redelivered chunk
 * re-scores nothing that is already scored.
 */
export async function runChunk(deps: ChunkDeps, runId: string, chunkNo: number): Promise<void> {
  const [chunk] = await deps.db.select().from(scoringChunks).where(and(eq(scoringChunks.runId, runId), eq(scoringChunks.chunkNo, chunkNo)));
  if (!chunk || chunk.status === 'DONE') return;
  const [run] = await deps.db.select().from(scoringRuns).where(eq(scoringRuns.id, runId));
  const half = Math.ceil(chunk.sheetIds.length / 2);
  await scoreSheets(deps.db, deps.clock, run.keyId, chunk.sheetIds.slice(0, half));
  if (deps.afterPartial) await deps.afterPartial();
  await scoreSheets(deps.db, deps.clock, run.keyId, chunk.sheetIds.slice(half));

  await deps.db.transaction(async (tx) => {
    await tx
      .update(scoringChunks)
      .set({ status: 'DONE', doneAt: deps.clock.now() })
      .where(and(eq(scoringChunks.runId, runId), eq(scoringChunks.chunkNo, chunkNo)));
    const [left] = await rows<{ n: number }>(tx, sql`select count(*)::int as n from scoring_chunks where run_id = ${runId} and status = 'PENDING'`);
    if (left.n > 0) return;
    // Last chunk: mark the run done exactly once, then ask the pipeline to re-normalise.
    const finished = await tx
      .update(scoringRuns)
      .set({ status: 'DONE', finishedAt: deps.clock.now() })
      .where(and(eq(scoringRuns.id, runId), eq(scoringRuns.status, 'RUNNING')))
      .returning();
    if (finished.length > 0) {
      log.info({ runId, shift: run.shift }, 're-scoring run finished');
      await enqueueJobs(tx, [{ queue: Queues.scoringPipeline, type: 'pipeline.normalise', payload: { reason: `scoring run ${runId} finished` } }]);
    }
  });
}

/** Safety net: chunks still PENDING long after queueing (their job was lost) are queued again. */
export async function requeueStuckChunks(db: Db, clock: Clock, olderThanMs: number): Promise<number> {
  return db.transaction(async (tx) => {
    const cutoff = new Date(clock.now().getTime() - olderThanMs).toISOString();
    const stuck = await rows<{ run_id: string; chunk_no: number }>(
      tx,
      sql`update scoring_chunks set enqueued_at = ${clock.now().toISOString()}
          where (run_id, chunk_no) in (select run_id, chunk_no from scoring_chunks where status = 'PENDING' and enqueued_at < ${cutoff} limit 2000)
          returning run_id, chunk_no`,
    );
    await enqueueJobs(tx, stuck.map((c) => ({ queue: Queues.scoring, type: 'scoring.chunk', priority: 5, payload: { runId: c.run_id, chunkNo: c.chunk_no } })));
    return stuck.length;
  });
}

/**
 * Safety net for a race: a sheet that arrives while a key's run is being created
 * can miss both the run and the per-sheet job. Any sheet without a score for
 * its shift's latest keys is queued again.
 */
export async function scoreMissing(db: Db): Promise<number> {
  const missing = await rows<{ key_id: string; sheet_id: string }>(
    db,
    sql`with latest as (
          select distinct on (shift, stage) id, shift from answer_keys order by shift, stage, version desc
        )
        select l.id as key_id, s.sheet_id from latest l
        join sheets s on s.shift = l.shift and not s.withdrawn
        where not exists (select 1 from scores sc where sc.sheet_id = s.sheet_id and sc.key_id = l.id)
        limit 5000`,
  );
  if (missing.length === 0) return 0;
  const byKey = new Map<string, string[]>();
  for (const m of missing) byKey.set(m.key_id, [...(byKey.get(m.key_id) ?? []), m.sheet_id]);
  await db.transaction(async (tx) => {
    for (const [keyId, sheetIds] of byKey) {
      for (let i = 0; i < sheetIds.length; i += 500) {
        await enqueueJobs(tx, [{ queue: Queues.scoring, type: 'scoring.sheet', priority: 3, payload: { keyId, sheetIds: sheetIds.slice(i, i + 500) } }]);
      }
    }
  });
  return missing.length;
}
