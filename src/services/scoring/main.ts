// Scoring service: keys, objections, scores, normalisation and result revisions.
import { and, eq, sql } from 'drizzle-orm';
import {
  Events,
  type ApplicantRegisteredV1,
  type ObjectionPaidV1,
  type RefundCompletedV1,
  type SheetFlaggedV1,
  type SheetReadV2,
  type ShiftScanClosedV1,
} from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import { upcast } from '../../contracts/versions';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { enqueueJobs } from '../../lib/outbox';
import { startRuntime } from '../../lib/runtime';
import { latestKey } from './keys';
import { registerRoutes } from './routes';
import { candidates, objections, sheets, shiftClosures } from './schema';

/** The newest scan.sheet-read shape this build understands. */
const SHEET_READ_SUPPORTED = 2;

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });

  await consumeEvents(rt, {
    [Events.ApplicantRegistered]: async (message, tx) => {
      const p = message.payload as ApplicantRegisteredV1;
      await tx.insert(candidates).values({ applicantId: p.applicantId, rollNo: p.rollNo, dob: p.dob, departmentPrefs: p.departmentPrefs }).onConflictDoNothing();
    },
    // Accepts v1 and v2 (upcast to v2). A future v3 is parked, not guessed at.
    [Events.SheetRead]: async (message, tx) => {
      const p = upcast<SheetReadV2>(message, SHEET_READ_SUPPORTED);
      // Statistics only (scenario 17 shows both shapes arriving side by side).
      await rt.redis.incr(`ph:stats:sheet-read:v${message.version}`);
      await tx
        .insert(sheets)
        .values({
          sheetId: p.sheetId,
          applicantId: p.applicantId,
          rollNo: p.rollNo,
          shift: p.shift,
          answers: p.answers,
          imageKey: p.imageKey,
          imageSha256: p.imageSha256,
          readMethod: p.readMethod,
          eventVersion: message.version,
          receivedAt: rt.clock.now(),
        })
        .onConflictDoUpdate({ target: sheets.sheetId, set: { withdrawn: false } });
      // Score it now against whatever keys its shift already has.
      for (const stage of ['PROVISIONAL', 'FINAL'] as const) {
        const key = await latestKey(tx, p.shift, stage);
        if (key) await enqueueJobs(tx, [{ queue: Queues.scoring, type: 'scoring.sheet', priority: 3, payload: { keyId: key.id, sheetIds: [p.sheetId] } }]);
      }
    },
    [Events.SheetFlagged]: async (message, tx) => {
      const p = message.payload as SheetFlaggedV1;
      if (p.withdrawn) await tx.update(sheets).set({ withdrawn: true }).where(eq(sheets.sheetId, p.sheetId));
    },
    [Events.ShiftScanClosed]: async (message, tx) => {
      const p = message.payload as ShiftScanClosedV1;
      await tx
        .insert(shiftClosures)
        .values({ shift: p.shift, sheetCount: p.sheetCount, manifestHash: p.manifestHash, closedAt: new Date(message.occurredAt) })
        .onConflictDoUpdate({ target: shiftClosures.shift, set: { sheetCount: p.sheetCount, manifestHash: p.manifestHash, closedAt: new Date(message.occurredAt) }, where: sql`${shiftClosures.closedAt} <= ${message.occurredAt}` });
      await enqueueJobs(tx, [{ queue: Queues.scoringPipeline, type: 'pipeline.normalise', payload: { reason: `shift ${p.shift} scanning closed` } }]);
    },
    [Events.ObjectionPaid]: async (message, tx) => {
      const p = message.payload as ObjectionPaidV1;
      await tx.update(objections).set({ status: 'PAID' }).where(and(eq(objections.id, p.objectionId), eq(objections.status, 'FILED')));
    },
    [Events.RefundCompleted]: async (message, tx) => {
      const p = message.payload as RefundCompletedV1;
      await tx.update(objections).set({ refunded: true }).where(eq(objections.id, p.objectionId));
    },
  });

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3005));
}

void main();
