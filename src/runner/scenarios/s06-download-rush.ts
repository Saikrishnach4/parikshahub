// Scenario 6: thousands of candidates try to download admit cards while
// generation is still running. They see where theirs is, and nothing falls over.
import type { Scenario } from '../scenario';
import { admitProgress, count, parallel, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard, waitAdmitCardsDone, waitFor } from '../steps';

export const scenario6: Scenario = {
  id: 6,
  title: 'Download rush during generation: queue position shown, no errors',
  defaultSize: 3000,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    await runAllocation(ctx);
    await ctx.platform.call('POST', '/api/exam/admin/chaos', { worker: 'admit-cards', slowMsPerJob: 300 }, ctx.controller);
    await ctx.platform.call('POST', '/api/exam/admit-cards/generate', {}, ctx.controller);
    await waitFor('the lookup to know queued cards', async () => {
      const s = await ctx.platform.call('GET', `/api/lookup/admit-cards/${ctx.world.applicants.at(-1)!.rollNo}?dob=${ctx.world.applicants.at(-1)!.dob}`);
      return s.status === 'QUEUED';
    }, 60_000, 500);

    const seen = { QUEUED: 0, READY: 0, other: 0, errors: 0 };
    let withPosition = 0;
    const latencies: number[] = [];
    const rush = [...ctx.world.applicants, ...ctx.world.applicants].slice(0, Math.max(2000, ctx.world.size));
    const started = Date.now();
    await parallel(rush, 100, async (a) => {
      const t = Date.now();
      const r = await ctx.platform.try('GET', `/api/lookup/admit-cards/${a.rollNo}?dob=${a.dob}`);
      latencies.push(Date.now() - t);
      if (r.status !== 200) seen.errors += 1;
      else if (r.body.status === 'QUEUED') {
        seen.QUEUED += 1;
        if (typeof r.body.ahead === 'number') withPosition += 1;
      } else if (r.body.status === 'READY') seen.READY += 1;
      else seen.other += 1;
    });
    const seconds = (Date.now() - started) / 1000;
    latencies.sort((x, y) => x - y);
    const progress = await admitProgress(ctx);
    checks.expect('generation was still running during the rush', count(progress, 'PENDING') > 0, `${count(progress, 'PENDING')} still pending after the rush`);
    checks.expect('no request failed', seen.errors === 0, `${rush.length} requests in ${seconds.toFixed(1)} s (${(rush.length / seconds).toFixed(0)}/s), p99 ${latencies[Math.floor(latencies.length * 0.99)]} ms`);
    checks.expect('everyone waiting sees their place in the queue', withPosition === seen.QUEUED && seen.QUEUED > 0, `${seen.QUEUED} queued (all with a position), ${seen.READY} ready`);
    await ctx.platform.call('POST', '/api/exam/admin/chaos', { worker: 'admit-cards', slowMsPerJob: 0 }, ctx.controller);
    await waitAdmitCardsDone(ctx);
    return {};
  },
};
