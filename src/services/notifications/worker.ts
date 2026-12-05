// Notifications worker. CHANNELS picks what this copy does, so SMS and WhatsApp
// senders scale separately:  CHANNELS=sms | whatsapp | scheduler | webhooks (comma separated).
import { Queues } from '../../contracts/topology';
import { consumeJobs, everyWithLock } from '../../lib/consumers';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { dispatchDue, fallbackUnreached, sendBatch } from './messages';
import { deliverDue } from './webhooks';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 6 });
  const roles = (process.env.CHANNELS ?? 'sms,whatsapp,scheduler,webhooks').split(',');
  const deps = { db: rt.db, redis: rt.redis, clock: rt.clock };

  if (roles.includes('sms')) {
    await consumeJobs(rt, Queues.sms, (m) => sendBatch(deps, 'SMS', (m.payload as { ids: string[] }).ids), Number(process.env.PREFETCH ?? 4));
  }
  if (roles.includes('whatsapp')) {
    await consumeJobs(rt, Queues.whatsapp, (m) => sendBatch(deps, 'WHATSAPP', (m.payload as { ids: string[] }).ids), Number(process.env.PREFETCH ?? 4));
  }
  if (roles.includes('scheduler')) {
    everyWithLock(rt, 7301, 500, async () => {
      await dispatchDue(rt.db, rt.clock);
    });
    everyWithLock(rt, 7302, 5000, async () => {
      await fallbackUnreached(rt.db, rt.clock);
    });
  }
  if (roles.includes('webhooks')) {
    everyWithLock(rt, 7303, 1000, async () => {
      await deliverDue(rt.db, rt.clock);
    });
  }
  log.info({ roles }, 'notifications worker started');
}

void main();
