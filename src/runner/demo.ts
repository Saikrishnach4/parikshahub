// Fills the system with a full, small exam so every role has something to look at:
// applicants paid, seats allocated, admit cards issued, sheets scanned, keys
// published, results live, and a few objections waiting for the expert.
import { formatReport } from './scenario';
import { checkAll } from './invariants';
import { createCtx, throughExamDay, throughFirstResult } from './steps';

export async function demo(seed: number, size: number): Promise<void> {
  const ctx = await createCtx(seed, size, (m) => console.log(`[demo] ${m}`));
  await throughExamDay(ctx, { admitCards: true });
  const staged = await throughFirstResult(ctx);
  const invariants = await checkAll(ctx, { notificationRefs: [] });
  console.log(formatReport({ id: 0, title: 'demo data', passed: true, checks: [], invariants, durationMs: 0 }));
  const a = ctx.world.applicants[0];
  console.log(`\nDemo ready. Revision ${staged.revisionNo} is live.`);
  console.log(`Candidate login example: roll number ${a.rollNo}, date of birth ${a.dob}`);
  console.log('Staff logins: controller / expert / reviewer / helpdesk / dept-DEPT01 / hub-H01, password demo1234');
}
