// Scenario 8: sheets the machine cannot read go to a review queue for people
// (scaled from 3,000). The rest of scoring does not wait for them. It must wait
// before a shift is closed, because results need every sheet of the shift.
import type { Scenario } from '../scenario';
import { closeShifts, examDay, publishKeys, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard, waitFor, waitIngested } from '../steps';

export const scenario8: Scenario = {
  id: 8,
  title: 'Unreadable sheets go to people; scoring carries on; shift close waits for them',
  defaultSize: 1200,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    await runAllocation(ctx);
    const faint = new Set<string>();
    const day = await examDay(ctx, {
      faultsFor: (_batchId, sheets) => {
        const chosen = sheets.filter((_, i) => i % 8 === 0).map((s) => s.serial);
        chosen.forEach((s) => faint.add(s));
        return { faint: chosen };
      },
    });
    await waitIngested(ctx, day.sheets.length);
    const queue = await ctx.platform.call<any[]>('GET', `/api/scanning/review?limit=${faint.size + 10}`, undefined, ctx.reviewer);
    checks.expect('every unreadable sheet is in the review queue', queue.length === faint.size && queue.every((s) => faint.has(s.serial)), `${queue.length} queued for ${faint.size} faint`);
    checks.expect('reviewers get the image', queue.every((s) => typeof s.imageUrl === 'string'));

    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
    await waitFor('readable sheets to be scored without waiting', async () => {
      const runs = await ctx.platform.call<any[]>('GET', '/api/scoring/runs', undefined, ctx.controller);
      const check = await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller);
      return runs.length >= 3 && runs.every((r) => r.status === 'DONE') && check.sheets === day.sheets.length - faint.size;
    }, 300_000, 1000);
    checks.expect('scoring went ahead with the readable sheets', true);
    const blocked = await ctx.platform.try('POST', '/api/scanning/shifts/1/close', {}, ctx.controller);
    checks.expect('a shift cannot close while its sheets wait for review', blocked.status === 409, `close answered ${blocked.status}`);

    const paper = new Map(day.sheets.map((s) => [s.serial, s]));
    for (const s of queue) await ctx.platform.call('POST', `/api/scanning/review/${s.id}`, { answers: paper.get(s.serial)!.answers }, ctx.reviewer);
    await waitFor('reviewed sheets to reach scoring', async () => (await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller)).sheets === day.sheets.length, 120_000, 1000);
    await closeShifts(ctx);
    const status = await ctx.platform.call('GET', '/api/scanning/shifts/1/status', undefined, ctx.controller);
    checks.expect('after review every shift closes', status.closure !== null, `shift 1 closed with ${status.closure?.sheetCount} sheets`);
    return {};
  },
};
