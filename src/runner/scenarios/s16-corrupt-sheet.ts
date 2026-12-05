// Scenario 16: a corrupt sheet image enters the queue. It does not block
// anything behind it, and someone is told. A rescan then replaces it.
import { uploadBatch } from '../../simulators/hub-client';
import type { Scenario } from '../scenario';
import { DEMO_PASSWORD, examDay, hubFor, registerApplicants, resetAll, runAllocation, scanCheck, settleAllFees, setupBoard, waitFor, waitIngested } from '../steps';

export const scenario16: Scenario = {
  id: 16,
  title: 'Corrupt sheet image: nothing blocked behind it, an alert raised, rescan accepted',
  defaultSize: 1200,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    await runAllocation(ctx);
    let corruptBatch = '';
    let corruptSerial = '';
    const day = await examDay(ctx, {
      faultsFor: (batchId, sheets) => {
        if (corruptBatch !== '') return {};
        corruptBatch = batchId;
        corruptSerial = sheets[Math.min(5, sheets.length - 1)].serial; // early in the queue, with sheets behind it
        return { corrupt: [corruptSerial] };
      },
    });

    const scan = await waitIngested(ctx, day.sheets.length);
    const state = (s: string) => scan.states.filter((x: any) => x.read_state === s).reduce((n: number, x: any) => n + x.n, 0);
    checks.expect('the corrupt sheet is set aside', state('CORRUPT') === 1, JSON.stringify(scan.states));
    checks.expect('every sheet behind it was still read', state('READ') === day.sheets.length - 1, `${state('READ')} read`);
    const alerts = await ctx.platform.call<any[]>('GET', '/api/notifications/alerts?limit=200', undefined, ctx.controller);
    const told = alerts.find((a) => a.ref === corruptSerial);
    checks.expect('someone is told (an ops alert names the sheet)', Boolean(told), told ? told.message : 'no alert');
    const shiftOf = Number(corruptSerial.slice(2, 3));
    const closeCorrupt = await ctx.platform.try('POST', `/api/scanning/shifts/${shiftOf}/close`, {}, ctx.controller);
    checks.expect('its shift cannot close while the sheet is unresolved', closeCorrupt.status === 409, `close answered ${closeCorrupt.status}`);

    // The hub rescans the paper sheet; the new image replaces the corrupt one.
    const hub = await ctx.platform.login(`hub-${hubFor(corruptBatch.split('-')[0])}`, DEMO_PASSWORD());
    const paper = day.batches.get(corruptBatch)!.find((s) => s.serial === corruptSerial)!;
    const rescan = await uploadBatch(ctx.platform, hub, `${corruptBatch}-RESCAN`, [paper], ctx.world.questions);
    checks.expect('the rescan replaces the corrupt image', rescan.outcomes.REPLACED_CORRUPT === 1, JSON.stringify(rescan.outcomes));
    await waitFor('the rescanned sheet to be read', async () => {
      const c = await scanCheck(ctx);
      return c.states.every((x: any) => x.read_state !== 'CORRUPT' && x.read_state !== 'UPLOADED');
    }, 60_000, 500);
    return {};
  },
};
