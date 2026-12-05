// Lookup API process. Scale this one for result day; it needs only Postgres (lookup DB) and Redis.
import { createApp, finish, listen } from '../../lib/http';
import { startRuntime } from '../../lib/runtime';
import { registerRoutes } from './read-api';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', poolSize: 20, withoutBroker: true });
  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3006));
}

void main();
