// Lookup projector: turns events and result snapshots into read models.
// Runs as its own process so heavy loading never slows down lookups.
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  Events,
  type AdmitCardsInvalidatedV1,
  type AdmitCardsIssuedV1,
  type AdmitCardsQueuedV1,
  type ApplicantRegisteredV1,
  type ResultRevisionStagedV1,
} from '../../contracts/events';
import { consumeEvents } from '../../lib/consumers';
import type { Tx } from '../../lib/db';
import { PermanentError } from '../../lib/errors';
import { log } from '../../lib/logger';
import { startRuntime, type Runtime } from '../../lib/runtime';
import { admitStatus, cardValidity, people, results, revisions } from './schema';

async function loadSnapshot(rt: Runtime, tx: Tx, p: ResultRevisionStagedV1): Promise<void> {
  await tx
    .insert(revisions)
    .values({ revisionNo: p.revisionNo, revisionId: p.revisionId, publishAt: new Date(p.publishAt), reason: p.reason, status: 'LOADING', snapshotKey: p.snapshotKey, snapshotSha256: p.snapshotSha256, entryCount: p.entryCount })
    .onConflictDoNothing();
  const snapshot = await rt.store.get(p.snapshotKey);
  const sha = createHash('sha256').update(snapshot).digest('hex');
  if (sha !== p.snapshotSha256) throw new PermanentError(`snapshot ${p.snapshotKey} hash mismatch`);
  const lines = snapshot.toString('utf8').split('\n').filter((l) => l.length > 0);
  await tx.delete(results).where(eq(results.revisionNo, p.revisionNo));
  for (let i = 0; i < lines.length; i += 2000) {
    await tx.insert(results).values(
      lines.slice(i, i + 2000).map((line) => {
        const entry = JSON.parse(line);
        return { revisionNo: p.revisionNo, rollNo: entry.rollNo, rank: entry.rank, selectedFor: entry.selectedFor, entry };
      }),
    );
  }
  // LOADED is set in the same transaction as the rows: a revision is either fully there or not at all.
  await tx.update(revisions).set({ status: 'LOADED', loadedAt: new Date() }).where(eq(revisions.revisionNo, p.revisionNo));
  log.info({ revisionNo: p.revisionNo, entries: lines.length }, 'result revision loaded');
}

async function main() {
  const rt = await startRuntime({ dbUrlEnv: 'DATABASE_URL' });

  await consumeEvents(
    rt,
    {
      [Events.ApplicantRegistered]: async (message, tx) => {
        const p = message.payload as ApplicantRegisteredV1;
        await tx.insert(people).values({ applicantId: p.applicantId, rollNo: p.rollNo, name: p.name, dob: p.dob }).onConflictDoNothing();
      },
      [Events.AdmitCardsQueued]: async (message, tx) => {
        const p = message.payload as AdmitCardsQueuedV1;
        for (const c of p.cards) {
          await tx
            .insert(cardValidity)
            .values({ cardId: c.cardId, applicantId: c.applicantId, rollNo: c.rollNo, version: c.version, status: 'QUEUED', centreCode: c.centreCode, shift: c.shift, seatNo: c.seatNo })
            .onConflictDoNothing();
          // Version guard: an older card arriving late never overwrites a newer one.
          await tx
            .insert(admitStatus)
            .values({ applicantId: c.applicantId, cardId: c.cardId, version: c.version, status: 'QUEUED', queuedSeq: c.queuedSeq, urgent: c.urgent, centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, updatedAt: new Date(message.occurredAt) })
            .onConflictDoUpdate({
              target: admitStatus.applicantId,
              set: { cardId: c.cardId, version: c.version, status: 'QUEUED', queuedSeq: c.queuedSeq, urgent: c.urgent, centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, pdfKey: null, updatedAt: new Date(message.occurredAt) },
              where: sql`${admitStatus.version} < ${c.version}`,
            });
        }
      },
      [Events.AdmitCardsIssued]: async (message, tx) => {
        const p = message.payload as AdmitCardsIssuedV1;
        for (const c of p.cards) {
          await tx
            .insert(cardValidity)
            .values({ cardId: c.cardId, applicantId: c.applicantId, rollNo: c.rollNo, version: c.version, status: 'VALID', centreCode: c.centreCode, shift: c.shift, seatNo: c.seatNo })
            .onConflictDoUpdate({ target: cardValidity.cardId, set: { status: 'VALID' }, where: sql`${cardValidity.status} <> 'INVALID'` });
          await tx
            .insert(admitStatus)
            .values({ applicantId: c.applicantId, cardId: c.cardId, version: c.version, status: 'READY', queuedSeq: 0, urgent: false, centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, pdfKey: c.pdfKey, updatedAt: new Date(c.issuedAt) })
            .onConflictDoUpdate({
              target: admitStatus.applicantId,
              set: { cardId: c.cardId, version: c.version, status: 'READY', pdfKey: c.pdfKey, centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, updatedAt: new Date(c.issuedAt) },
              where: sql`${admitStatus.version} <= ${c.version}`,
            });
        }
      },
      [Events.AdmitCardsInvalidated]: async (message, tx) => {
        const p = message.payload as AdmitCardsInvalidatedV1;
        for (const c of p.cards) {
          // Insert-or-update so an invalidation that arrives before the card itself still wins.
          await tx
            .insert(cardValidity)
            .values({ cardId: c.cardId, applicantId: c.applicantId, rollNo: '', version: c.version, status: 'INVALID', reason: c.reason, centreCode: '', shift: 0, seatNo: 0 })
            .onConflictDoUpdate({ target: cardValidity.cardId, set: { status: 'INVALID', reason: c.reason } });
        }
      },
      [Events.ResultRevisionStaged]: async (message, tx) => {
        await loadSnapshot(rt, tx, message.payload as ResultRevisionStagedV1);
      },
    },
    { prefetch: 10 },
  );
  log.info('lookup projector started');
}

void main();
