// Scoring worker: scores sheets in chunks. Run several copies for big re-scoring runs.
import { sql } from 'drizzle-orm';
import { Queues } from '../../contracts/topology';
import { consumeJobs, everyWithLock } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { requeueStuckChunks, runChunk, scoreMissing, scoreSheets } from './rescoring';
import { CHAOS_KEY } from './routes';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 6 });

  // Chaos hook: crash after N chunks, half-way through a chunk (some sheets scored, chunk not done).
  let chunksSeen = 0;
  const maybeCrash = async () => {
    const raw = await rt.redis.get(CHAOS_KEY);
    if (raw !== null && chunksSeen > Number(raw)) {
      await rt.redis.del(CHAOS_KEY);
      await rt.redis.incr(`${CHAOS_KEY}:crashes`);
      log.error('chaos: scoring worker crashing on purpose half-way through a chunk');
      process.exit(137);
    }
  };

  await consumeJobs(
    rt,
    Queues.scoring,
    async (message) => {
      if (message.type === 'scoring.chunk') {
        chunksSeen += 1;
        const { runId, chunkNo } = message.payload as { runId: string; chunkNo: number };
        await runChunk({ db: rt.db, clock: rt.clock, afterPartial: maybeCrash }, runId, chunkNo);
      } else {
        const { keyId, sheetIds } = message.payload as { keyId: string; sheetIds: string[] };
        await scoreSheets(rt.db, rt.clock, keyId, sheetIds);
      }
    },
    Number(process.env.PREFETCH ?? 2),
  );

  everyWithLock(rt, 7201, 15_000, async () => {
    const waiting = await rows<{ n: number }>(rt.db, sql`select count(*)::int as n from outbox where published_at is null and destination = ${Queues.scoring}`);
    if (waiting[0].n > 0 || (await rt.broker.depth(Queues.scoring)) > 0) return;
    const n = await requeueStuckChunks(rt.db, rt.clock, 60_000);
    if (n > 0) log.warn({ chunks: n }, 're-queued stuck scoring chunks');
    const missing = await scoreMissing(rt.db);
    if (missing > 0) log.warn({ sheets: missing }, 'queued sheets that had no score for the latest key');
  });
  log.info('scoring worker started');
}

void main();
