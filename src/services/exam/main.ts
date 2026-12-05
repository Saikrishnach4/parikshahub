// Exam service: centres, seat allocation and admit cards.
import { eq, sql } from 'drizzle-orm';
import { Events, type ApplicantPhotoUpdatedV1, type ApplicantRegisteredV1, type FeeSettledV1 } from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { startRuntime } from '../../lib/runtime';
import { supersedeCards } from './admit-cards';
import { registerRoutes } from './routes';
import { candidates } from './schema';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });

  await consumeEvents(rt, {
    [Events.ApplicantRegistered]: async (message, tx) => {
      const p = message.payload as ApplicantRegisteredV1;
      await tx
        .insert(candidates)
        .values({
          applicantId: p.applicantId,
          rollNo: p.rollNo,
          name: p.name,
          districtPrefs: p.districtPrefs,
          needsGroundFloor: p.needsGroundFloor,
          needsScribe: p.needsScribe,
          appliedAt: p.appliedAt,
          photoKey: p.photoKey,
          photoVersion: p.photoVersion,
        })
        .onConflictDoNothing();
    },
    [Events.FeeSettled]: async (message, tx) => {
      const p = message.payload as FeeSettledV1;
      await tx.update(candidates).set({ feeSettled: true }).where(eq(candidates.applicantId, p.applicantId));
    },
    // A new photo: only this candidate's card is regenerated, ahead of the bulk run.
    [Events.ApplicantPhotoUpdated]: async (message, tx) => {
      const p = message.payload as ApplicantPhotoUpdatedV1;
      const updated = await tx
        .update(candidates)
        .set({ photoKey: p.photoKey, photoVersion: p.photoVersion })
        .where(sql`${candidates.applicantId} = ${p.applicantId} and ${candidates.photoVersion} < ${p.photoVersion}`)
        .returning();
      if (updated.length === 0) return; // older or repeated photo event
      await supersedeCards(tx, rt.clock, [p.applicantId], `Photo updated to version ${p.photoVersion}`);
    },
  });

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3003));
}

void main();
