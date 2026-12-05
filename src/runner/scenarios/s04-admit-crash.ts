// Scenario 4: bulk admit card generation; a worker is killed half-way; the run
// finishes with no gaps and no duplicates.
import type { Scenario } from '../scenario';
import { admitProgress, count, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard, waitAdmitCardsDone, waitFor } from '../steps';

export const scenario4: Scenario = {
  id: 4,
  title: 'Admit card worker killed half-way; no gaps, no duplicates',
  defaultSize: 3000,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    const run = await runAllocation(ctx);
    await ctx.platform.call('POST', '/api/exam/admin/chaos', { worker: 'admit-cards', crashAfter: Math.floor(run.allocated / 2) }, ctx.controller);
    const queued = await ctx.platform.call('POST', '/api/exam/admit-cards/generate', {}, ctx.controller);
    checks.expect('every seated candidate queued', queued.queued === run.allocated, `${queued.queued} queued`);

    await waitFor('the worker to crash', async () => (await ctx.platform.call('GET', '/api/exam/admin/chaos', undefined, ctx.controller))['admit-cards'] > 0, 300_000, 1000);
    const atCrash = await admitProgress(ctx);
    checks.expect('the crash happened mid-run', count(atCrash, 'PENDING') > 0, `${count(atCrash, 'READY')} ready, ${count(atCrash, 'PENDING')} pending at the crash`);

    await waitAdmitCardsDone(ctx);
    const done = await admitProgress(ctx);
    checks.expect('no gaps: every seated candidate has a ready card', count(done, 'READY') === run.allocated && done.seatedWithoutCard === 0, `${count(done, 'READY')} of ${run.allocated}`);
    checks.expect('no duplicates: one valid card each', done.duplicateValidCards === 0);
    checks.expect('cards match seats', done.cardsNotMatchingSeat === 0);
    const sample = ctx.world.applicants[0];
    const status = await ctx.platform.call('GET', `/api/lookup/admit-cards/${sample.rollNo}?dob=${sample.dob}`);
    checks.expect('candidates can download their card', status.status === 'READY' && Boolean(status.downloadUrl), status.status);
    return {};
  },
};
