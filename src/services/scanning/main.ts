// Scanning service: resumable uploads from hubs, human review and attendance.
import { eq } from 'drizzle-orm';
import { Events, type ApplicantRegisteredV1 } from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { startRuntime } from '../../lib/runtime';
import { registerRoutes } from './routes';
import { rolls, sheets } from './schema';
import { evaluateRelease } from './sheets';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });

  await consumeEvents(rt, {
    [Events.ApplicantRegistered]: async (message, tx) => {
      const p = message.payload as ApplicantRegisteredV1;
      await tx.insert(rolls).values({ rollNo: p.rollNo, applicantId: p.applicantId }).onConflictDoNothing();
      // A sheet may have been read before we learned about this roll number.
      const waiting = await tx.select({ id: sheets.id }).from(sheets).where(eq(sheets.rollNo, p.rollNo));
      for (const s of waiting) await evaluateRelease(tx, s.id);
    },
  });

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3004));
}

void main();
