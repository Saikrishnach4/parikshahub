// Ingest worker: reads uploaded sheet images (OMR). Scale it with more copies.
import { Queues } from '../../contracts/topology';
import { consumeJobs } from '../../lib/consumers';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { ingestSheet } from './sheets';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 6 });
  await consumeJobs(
    rt,
    Queues.ingest,
    async (message) => {
      await ingestSheet({ db: rt.db, store: rt.store, clock: rt.clock }, (message.payload as { sheetId: string }).sheetId);
    },
    Number(process.env.PREFETCH ?? 5),
  );
  log.info({ sheetReadVersion: process.env.SHEET_READ_VERSION ?? 2 }, 'ingest worker started');
}

void main();
