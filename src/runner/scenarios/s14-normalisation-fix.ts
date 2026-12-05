// Scenario 14: after publication, one shift's normalisation is found to be wrong.
// A corrected revision is published, ranks change, and every affected department
// is notified, including one whose endpoint is down for a day.
import type { Scenario } from '../scenario';
import { DEMO_PASSWORD, advanceClock, clockNow, closeShifts, lookupResult, publishKeys, sleep, stageRevision, throughExamDay, waitFor, waitReadyToPublish } from '../steps';
import { revisedKey } from '../world';

async function latestNormalisation(ctx: Parameters<Scenario['run']>[0]) {
  const list = await ctx.platform.call<any[]>('GET', '/api/scoring/normalisations', undefined, ctx.controller);
  return list.at(-1);
}

export const scenario14: Scenario = {
  id: 14,
  title: 'Wrong normalisation corrected after publication; ranks change; a down department still told',
  defaultSize: 1200,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    await closeShifts(ctx);
    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
    await publishKeys(ctx, 'FINAL', (s) => revisedKey(ctx.world, s), 'final key');
    await waitReadyToPublish(ctx);

    // The mistake: shift 2's normalisation is computed with a wrong mean.
    const good = await latestNormalisation(ctx);
    await ctx.platform.call('POST', '/api/scoring/normalisations', { reason: 'shift 2 statistics (wrong mean, found later)', fault: { shift: 2, meanOffset: 8 } }, ctx.controller);
    const wrong = await waitFor('the faulty normalisation', async () => {
      const n = await latestNormalisation(ctx);
      return n.version > good.version ? n : undefined;
    }, 120_000, 500);
    const r1 = await stageRevision(ctx, 'First publication');
    await advanceClock(ctx, r1.publishAt.getTime() - (await clockNow(ctx)).getTime() + 1000);
    await waitFor('revision 1 webhooks delivered', async () => {
      const w = await ctx.platform.call<any[]>('GET', '/api/notifications/webhooks', undefined, ctx.controller);
      return w.length > 0 && w.every((x) => x.status === 'DELIVERED');
    }, 120_000, 1000);

    // The fix: recompute and publish revision 2.
    await ctx.platform.call('POST', '/api/scoring/normalisations', { reason: 'corrected shift 2 statistics' }, ctx.controller);
    await waitFor('the corrected normalisation', async () => ((await latestNormalisation(ctx)).version > wrong.version ? true : undefined), 120_000, 500);
    const r2 = await stageRevision(ctx, 'Shift 2 normalisation corrected (wrong mean in revision 1)');
    const affected = await waitFor('department notices for revision 2', async () => {
      const w = await ctx.platform.call<any[]>('GET', '/api/notifications/webhooks', undefined, ctx.controller);
      const list = w.filter((x) => x.revision_no === r2.revisionNo);
      return list.length > 0 ? list.map((x) => x.department_code as string) : undefined;
    }, 120_000, 1000);
    await sleep(2000);
    const downDept = affected[0];
    await ctx.sims.department.faults({ down: [downDept] });
    await advanceClock(ctx, r2.publishAt.getTime() - (await clockNow(ctx)).getTime() + 1000);

    // Ranks changed, and candidates see both revisions and why.
    const writers = new Set(day.sheets.map((s) => s.rollNo));
    const sample = ctx.world.applicants.filter((a) => writers.has(a.rollNo)).slice(0, 150);
    let rankChanged = 0;
    let historyShown = 0;
    for (const a of sample) {
      const r = await lookupResult(ctx, a);
      if (r.body.revisions?.length === 2) historyShown += 1;
      const [now, before] = r.body.revisions ?? [];
      if (now?.entry && before?.entry && now.entry.rank !== before.entry.rank) rankChanged += 1;
    }
    checks.expect('candidates see revision 2 with its reason and revision 1', historyShown === sample.length, `${historyShown}/${sample.length}`);
    checks.expect('ranks changed', rankChanged > 0, `${rankChanged} of ${sample.length} sampled ranks changed`);

    // Up departments get it now; the down one keeps being retried for a day.
    await waitFor('up departments to receive revision 2', async () => {
      const ledger = await ctx.sims.department.call('GET', '/ledger');
      return affected.filter((d) => d !== downDept).every((d) => (ledger.departments[d] ?? []).includes(r2.revisionNo));
    }, 120_000, 1000);
    for (let hour = 0; hour < 24; hour++) {
      await advanceClock(ctx, 3600_000);
      await sleep(1200);
    }
    const stillDown = await ctx.sims.department.call('GET', '/ledger');
    checks.expect('the down department was retried all day', stillDown.rejectedDown >= 5, `${stillDown.rejectedDown} refused attempts`);
    await ctx.sims.department.faults({ down: [] });
    await advanceClock(ctx, 3600_000);
    const ledger = await waitFor('the department, back up, to receive revision 2', async () => {
      const l = await ctx.sims.department.call('GET', '/ledger');
      return (l.departments[downDept] ?? []).includes(r2.revisionNo) ? l : undefined;
    }, 60_000, 1000);
    checks.expect('every affected department notified once, signatures valid', ledger.badSignature === 0 && ledger.duplicates === 0, `${affected.length} departments; bad signatures ${ledger.badSignature}; duplicates ${ledger.duplicates}`);
    const selections = await ctx.platform.call('GET', `/api/lookup/departments/${downDept}/selections`, undefined, await ctx.platform.login(`dept-${downDept}`, DEMO_PASSWORD()));
    checks.expect('the department can also pull the current list', selections.revisionNo === r2.revisionNo, `revision ${selections.revisionNo}`);
    return {};
  },
};
