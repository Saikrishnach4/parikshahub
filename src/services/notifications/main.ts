// Notifications service: turns events into candidate messages and department webhooks.
import {
  Events,
  type AdmitCardsIssuedV1,
  type ApplicantRegisteredV1,
  type OpsAlertV1,
  type ResultRevisionStagedV1,
  type SelectionChangedV1,
} from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import { createApp, finish, listen } from '../../lib/http';
import { log } from '../../lib/logger';
import { startRuntime } from '../../lib/runtime';
import { createNotifications } from './messages';
import { registerRoutes } from './routes';
import { resultRecipients } from './result-recipients';
import { alerts, contacts, webhookDeliveries } from './schema';

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL', relay: true });
  const primary = (process.env.RESULT_PRIMARY_CHANNEL ?? 'SMS') as 'SMS' | 'WHATSAPP';

  await consumeEvents(rt, {
    [Events.ApplicantRegistered]: async (message, tx) => {
      const p = message.payload as ApplicantRegisteredV1;
      await tx.insert(contacts).values({ applicantId: p.applicantId, rollNo: p.rollNo, phone: p.phone, whatsappOptIn: p.whatsappOptIn }).onConflictDoNothing();
    },
    // One message per card version: a re-issued card is a new message; a repeated event is not.
    [Events.AdmitCardsIssued]: async (message, tx) => {
      const p = message.payload as AdmitCardsIssuedV1;
      for (const c of p.cards) {
        const text = c.version > 1
          ? `SSRB: your admit card was re-issued (v${c.version}): centre ${c.centreCode}, shift ${c.shift}, seat ${c.seatNo}. Older cards are invalid.`
          : `SSRB: your admit card is ready: centre ${c.centreCode}, shift ${c.shift}.`;
        await createNotifications(tx, [c.applicantId], { ref: `ADMIT:${c.cardId}`, text, channel: 'SMS', notBefore: rt.clock.now() });
      }
    },
    // Scheduled for the publication minute; nothing goes out before it.
    [Events.ResultRevisionStaged]: async (message, tx) => {
      const p = message.payload as ResultRevisionStagedV1;
      const recipients = await resultRecipients(rt.store, p, tx);
      const text = p.revisionNo === 1
        ? 'SSRB: the exam result is published. Check yours with your roll number and date of birth.'
        : `SSRB: result revision ${p.revisionNo} is published (${p.reason}). Your marks or rank changed; see the result page for why.`;
      const created = await createNotifications(tx, recipients, { ref: `RESULT:r${p.revisionNo}`, text, channel: primary, notBefore: new Date(p.publishAt) });
      log.info({ revisionNo: p.revisionNo, created }, 'result notifications scheduled');
    },
    [Events.SelectionChanged]: async (message, tx) => {
      const p = message.payload as SelectionChangedV1;
      const publishAt = new Date(p.publishAt);
      await tx
        .insert(webhookDeliveries)
        .values({ sourceEventId: message.messageId, departmentCode: p.departmentCode, revisionNo: p.revisionNo, payload: p, status: 'PENDING', notBefore: publishAt, nextAttemptAt: publishAt, createdAt: rt.clock.now() })
        .onConflictDoNothing();
    },
    [Events.OpsAlert]: async (message, tx) => {
      const p = message.payload as OpsAlertV1;
      await tx.insert(alerts).values({ severity: p.severity, source: p.source, message: p.message, ref: p.ref, at: new Date(message.occurredAt) });
    },
  });

  const app = createApp();
  registerRoutes(app, rt);
  finish(app);
  await listen(app, Number(process.env.PORT ?? 3007));
}

void main();
