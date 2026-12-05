// Answer keys: publishing a version starts re-scoring of its shift.
import { and, desc, eq, sql } from 'drizzle-orm';
import { Events } from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import type { Db, DbOrTx, Tx } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { enqueueJobs, publishEvent } from '../../lib/outbox';
import type { KeyItem } from './marking';
import { answerKeys, scoringChunks, scoringRuns, sheets } from './schema';

/** Sheets per re-scoring job. Smaller chunks repeat less work after a crash. */
export const SHEETS_PER_CHUNK = Number(process.env.SCORING_CHUNK_SIZE ?? 500);
export type AnswerKey = typeof answerKeys.$inferSelect;

/** The newest key of a stage for a shift (FINAL beats PROVISIONAL when stage is omitted). */
export async function latestKey(db: DbOrTx, shift: number, stage?: 'PROVISIONAL' | 'FINAL'): Promise<AnswerKey | undefined> {
  const where = stage ? and(eq(answerKeys.shift, shift), eq(answerKeys.stage, stage)) : eq(answerKeys.shift, shift);
  const [key] = await db.select().from(answerKeys).where(where).orderBy(desc(answerKeys.version)).limit(1);
  return key;
}

export function validateItems(items: KeyItem[], questions: number): void {
  if (items.length !== questions) throw new HttpError(400, `Key must have exactly ${questions} questions`, 'bad_key');
  items.forEach((item, i) => {
    if (item.q !== i + 1) throw new HttpError(400, `Question ${i + 1} is missing or out of order`, 'bad_key');
    if (!item.dropped && item.correct.length === 0) throw new HttpError(400, `Question ${item.q} has no correct answer`, 'bad_key');
  });
}

/**
 * Publishes a new key version for a shift and, in the same transaction, creates
 * the re-scoring run for every sheet of that shift. Nothing can be half-applied:
 * either the key exists and its run is queued, or neither.
 */
export async function publishKey(
  db: Db,
  clock: Clock,
  input: { shift: number; stage: 'PROVISIONAL' | 'FINAL'; items: KeyItem[]; note: string; objectionDeadline?: Date; publishedBy: string },
): Promise<{ key: AnswerKey; runId: string; sheets: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4242, ${input.shift})`);
    const previous = await latestKey(tx, input.shift);
    const [key] = await tx
      .insert(answerKeys)
      .values({
        shift: input.shift,
        version: (previous?.version ?? 0) + 1,
        stage: input.stage,
        items: input.items,
        note: input.note,
        objectionDeadline: input.objectionDeadline,
        publishedBy: input.publishedBy,
        publishedAt: clock.now(),
      })
      .returning();
    const run = await startRun(tx, clock, key);
    await publishEvent(tx, { type: Events.KeyPublished, payload: { keyId: key.id, shift: key.shift, version: key.version, stage: key.stage } });
    return { key, ...run };
  });
}

export async function startRun(tx: Tx, clock: Clock, key: AnswerKey): Promise<{ runId: string; sheets: number }> {
  const ids = (await tx.select({ id: sheets.sheetId }).from(sheets).where(and(eq(sheets.shift, key.shift), eq(sheets.withdrawn, false))).orderBy(sheets.sheetId)).map((r) => r.id);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += SHEETS_PER_CHUNK) chunks.push(ids.slice(i, i + SHEETS_PER_CHUNK));
  const [run] = await tx
    .insert(scoringRuns)
    .values({ keyId: key.id, shift: key.shift, totalSheets: ids.length, totalChunks: chunks.length, status: chunks.length === 0 ? 'DONE' : 'RUNNING', createdAt: clock.now(), finishedAt: chunks.length === 0 ? clock.now() : null })
    .returning();
  for (let i = 0; i < chunks.length; i += 500) {
    await tx.insert(scoringChunks).values(chunks.slice(i, i + 500).map((sheetIds, j) => ({ runId: run.id, chunkNo: i + j, sheetIds, status: 'PENDING' as const, enqueuedAt: clock.now() })));
  }
  await enqueueJobs(
    tx,
    chunks.map((_, chunkNo) => ({ queue: Queues.scoring, type: 'scoring.chunk', payload: { runId: run.id, chunkNo } })),
  );
  if (chunks.length === 0) {
    await enqueueJobs(tx, [{ queue: Queues.scoringPipeline, type: 'pipeline.normalise', payload: { reason: `key ${key.id} published` } }]);
  }
  return { runId: run.id, sheets: ids.length };
}
