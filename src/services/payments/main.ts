// Payments service: exam fees, objection fees and refunds.
import { Events, type ApplicantRegisteredV1, type ObjectionDecidedV1, type ObjectionFiledV1 } from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { startRuntime } from '../../lib/runtime';
import { refundObjection } from './ledger';
import { registerRoutes } from './routes';
import { orders, payers } from './schema';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });

  await consumeEvents(rt, {
    [Events.ApplicantRegistered]: async (message, tx) => {
      const p = message.payload as ApplicantRegisteredV1;
      await tx.insert(payers).values({ applicantId: p.applicantId, feeWaiver: p.feeWaiver }).onConflictDoNothing();
    },
    [Events.ObjectionFiled]: async (message, tx) => {
      const p = message.payload as ObjectionFiledV1;
      await tx
        .insert(orders)
        .values({ purpose: 'OBJECTION', reference: p.objectionId, applicantId: p.applicantId, amountPaise: p.amountPaise, createdAt: rt.clock.now() })
        .onConflictDoNothing();
    },
    [Events.ObjectionDecided]: async (message, tx) => {
      const p = message.payload as ObjectionDecidedV1;
      if (p.upheld) await refundObjection(tx, rt.clock, p.objectionId);
    },
  });

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3002));
}

void main();
