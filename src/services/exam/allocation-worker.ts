// Allocation worker: runs full allocations and centre relocations, one at a time.
import { Queues } from '../../contracts/topology';
import { consumeJobs } from '../../lib/consumers';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { runAllocation } from './allocation-runner';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 4 });
  await consumeJobs(rt, Queues.allocation, async (message) => {
    await runAllocation(rt.db, rt.clock, (message.payload as { runId: string }).runId);
  });
  log.info('allocation worker started');
}

void main();
