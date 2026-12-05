// Who to tell about a result revision. Revision 1: everyone in it. Later
// revisions: only candidates whose rank, marks or selection changed, found by
// comparing the two snapshots (the events carry a pointer, not 9 lakh rows).
import { desc, sql } from 'drizzle-orm';
import type { ResultRevisionStagedV1 } from '../../contracts/events';
import type { Tx } from '../../lib/db';
import type { ObjectStore } from '../../lib/s3';
import { contacts, knownRevisions } from './schema';

function parse(snapshot: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of snapshot.toString('utf8').split('\n')) {
    if (!line) continue;
    const e = JSON.parse(line);
    out.set(e.rollNo, JSON.stringify([e.rank, e.normalised, e.raw, e.selectedFor]));
  }
  return out;
}

export async function resultRecipients(store: ObjectStore, p: ResultRevisionStagedV1, tx: Tx): Promise<string[]> {
  const current = parse(await store.get(p.snapshotKey));
  const [previous] = await tx.select().from(knownRevisions).where(sql`${knownRevisions.revisionNo} < ${p.revisionNo}`).orderBy(desc(knownRevisions.revisionNo)).limit(1);
  await tx.insert(knownRevisions).values({ revisionNo: p.revisionNo, snapshotKey: p.snapshotKey }).onConflictDoNothing();
  let rollNos = [...current.keys()];
  if (previous) {
    const before = parse(await store.get(previous.snapshotKey));
    rollNos = rollNos.filter((roll) => before.get(roll) !== current.get(roll));
  }
  const wanted = new Set(rollNos);
  const people = await tx.select({ applicantId: contacts.applicantId, rollNo: contacts.rollNo }).from(contacts);
  return people.filter((c) => wanted.has(c.rollNo)).map((c) => c.applicantId);
}
