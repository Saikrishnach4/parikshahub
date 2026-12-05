// Pipeline worker: normalisation versions and result revisions, one step at a time.
import { Queues } from '../../contracts/topology';
import { consumeJobs } from '../../lib/consumers';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { buildRevision, normaliseIfReady, type NormaliseOptions } from './pipeline';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 4 });
  await consumeJobs(rt, Queues.scoringPipeline, async (message) => {
    if (message.type === 'pipeline.normalise') {
      const result = await normaliseIfReady(rt.db, rt.clock, message.payload as NormaliseOptions);
      log.info(result, 'normalise step');
    } else if (message.type === 'pipeline.build-revision') {
      await buildRevision(rt.db, rt.store, rt.clock, (message.payload as { revisionId: string }).revisionId);
    }
  });
  log.info('pipeline worker started');
}

void main();
