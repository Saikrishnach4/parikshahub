// Admit card worker: renders PDFs into object storage. Run as many copies as you like.
import { sql } from 'drizzle-orm';
import { Queues } from '../../contracts/topology';
import { consumeJobs, everyWithLock } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { log } from '../../lib/logger';
import { sleep } from '../../lib/outbox';
import { startRuntime } from '../../lib/runtime';
import { renderCards, requeueStuckCards } from './admit-cards';
import { CHAOS_KEY } from './routes';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 4 });

  // Chaos hook for the scenario runner: after N cards, die mid-job (PDFs uploaded, not yet marked READY).
  let renderedSinceStart = 0;
  const maybeCrash = async () => {
    const raw = await rt.redis.get(CHAOS_KEY('admit-cards'));
    if (raw === null) return;
    if (renderedSinceStart >= Number(raw)) {
      await rt.redis.del(CHAOS_KEY('admit-cards'));
      await rt.redis.incr(`${CHAOS_KEY('admit-cards')}:crashes`);
      log.error('chaos: admit card worker crashing on purpose in the middle of a job');
      process.exit(137);
    }
  };

  await consumeJobs(
    rt,
    Queues.admitCards,
    async (message) => {
      const { cardIds } = message.payload as { cardIds: string[] };
      // Scenario switch: slow each job down so a bulk run stays "in progress" long enough to watch.
      const slowMs = Number((await rt.redis.get(`${CHAOS_KEY('admit-cards')}:slow-ms`)) ?? 0);
      if (slowMs > 0) await sleep(slowMs);
      renderedSinceStart += cardIds.length;
      await renderCards({ db: rt.db, clock: rt.clock, store: rt.store, beforeCommit: maybeCrash }, cardIds);
    },
    Number(process.env.PREFETCH ?? 1),
  );

  // No gaps: re-queue cards that stayed PENDING with nothing left in the queue or outbox for them.
  everyWithLock(rt, 7101, 15_000, async () => {
    const waiting = await rows<{ n: number }>(rt.db, sql`select count(*)::int as n from outbox where published_at is null and destination = ${Queues.admitCards}`);
    if (waiting[0].n > 0 || (await rt.broker.depth(Queues.admitCards)) > 0) return;
    await requeueStuckCards(rt.db, rt.clock, 60_000);
  });
  log.info('admit card worker started');
}

void main();
