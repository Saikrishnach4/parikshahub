// Registration service: applications, photos and logins.
import { eq } from 'drizzle-orm';
import { Events, type FeeSettledV1 } from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { startRuntime } from '../../lib/runtime';
import { registerRoutes } from './routes';
import { applicants } from './schema';
import { ensureDemoStaff } from './demo-staff';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });

  await consumeEvents(rt, {
    // Keep a copy of the fee status so the applicant page can show it.
    [Events.FeeSettled]: async (message, tx) => {
      const p = message.payload as FeeSettledV1;
      await tx.update(applicants).set({ feeStatus: p.mode }).where(eq(applicants.id, p.applicantId));
    },
  });

  if (process.env.DEMO_USERS !== 'false') await ensureDemoStaff(rt.db);

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3001));
}

void main();
