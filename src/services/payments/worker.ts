// Payments worker: reconciles open attempts against the gateway and executes refunds.
import { consumeJobs, everyWithLock } from '../../lib/consumers';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { Queues } from '../../contracts/topology';
import { dueAttempts, executeRefund, reconcileAttempt } from './ledger';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL' });

  // Refunds: retried with back-off by the broker; the gateway deduplicates by refund ID.
  await consumeJobs(
    rt,
    Queues.refunds,
    async (message) => {
      await executeRefund(rt.db, rt.clock, (message.payload as { refundId: string }).refundId);
    },
    10,
  );

  // Reconciler: asks the gateway about every attempt that is still open.
  everyWithLock(rt, 7001, 1000, async () => {
    const due = await dueAttempts(rt.db, rt.clock, 200);
    for (const attempt of due) {
      await reconcileAttempt(rt.db, rt.clock, attempt).catch((err) =>
        log.warn({ err: String(err), attemptId: attempt.id }, 'reconcile failed; will retry'),
      );
    }
  });
  log.info('payments worker started');
}

void main();
