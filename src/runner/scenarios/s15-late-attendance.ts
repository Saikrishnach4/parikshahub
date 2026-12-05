// Scenario 15: attendance from a centre arrives hours late and out of order,
// because the centre was offline. A sheet uploaded for a candidate marked absent
// is flagged, not scored.
import type { Scenario } from '../scenario';
import { DEMO_PASSWORD, advanceClock, allSeats, clockNow, examDay, hubFor, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard, waitFor, waitIngested } from '../steps';
import { serialFor } from '../world';

export const scenario15: Scenario = {
  id: 15,
  title: 'Late, out-of-order attendance; a sheet for an absent candidate is flagged, not scored',
  defaultSize: 1200,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    await runAllocation(ctx);
    const seats = await allSeats(ctx);
    const offline = seats[0].centreCode;
    const atOffline = seats.filter((s) => s.centreCode === offline);
    const examTime = new Date((await clockNow(ctx)).getTime() - 3600_000).getTime();

    const day = await examDay(ctx, { offlineCentres: new Set([offline]) });
    await waitIngested(ctx, day.sheets.length);
    const scoringCount = async () => (await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller)).sheets as number;
    await waitFor('the other centres to reach scoring', async () => (await scoringCount()) === day.sheets.length - atOffline.length, 120_000, 1000);
    checks.expect('sheets without attendance are held back', (await scoringCount()) === day.sheets.length - atOffline.length, `${atOffline.length} held`);

    // Hours later the centre comes back online and sends everything, newest first.
    await advanceClock(ctx, 4 * 3600_000);
    const [absentOne, flipFlop, ...rest] = atOffline;
    const at = (minutes: number) => new Date(examTime + minutes * 60_000).toISOString();
    const records = [
      { rollNo: absentOne.rollNo, shift: absentOne.shift, status: 'ABSENT' as const, recordedAt: at(90) }, // the final word
      ...rest.map((s) => ({ rollNo: s.rollNo, shift: s.shift, status: 'PRESENT' as const, recordedAt: at(20) })),
      { rollNo: flipFlop.rollNo, shift: flipFlop.shift, status: 'PRESENT' as const, recordedAt: at(60) },
      { rollNo: absentOne.rollNo, shift: absentOne.shift, status: 'PRESENT' as const, recordedAt: at(10) }, // older: ignored
      { rollNo: flipFlop.rollNo, shift: flipFlop.shift, status: 'ABSENT' as const, recordedAt: at(5) }, // older: ignored
    ];
    const hub = await ctx.platform.login(`hub-${hubFor(offline)}`, DEMO_PASSWORD());
    const sent = await ctx.platform.call('POST', '/api/scanning/attendance', { centreCode: offline, records }, hub);
    checks.expect('older records arriving later are ignored', sent.ignoredOlder === 2, JSON.stringify(sent));

    await waitFor('the late centre to reach scoring', async () => (await scoringCount()) === day.sheets.length - 1, 120_000, 1000);
    const absentSheet = await ctx.platform.call('GET', `/api/scanning/sheets/${serialFor(absentOne.rollNo, absentOne.shift)}`, undefined, ctx.controller);
    checks.expect('the absent candidate\'s sheet is flagged, not released', absentSheet.release === 'HELD_ABSENT', `release ${absentSheet.release}`);
    const absentScore = await ctx.platform.try('GET', `/api/scoring/candidates/${absentOne.applicantId}/response-sheet`, undefined, ctx.controller);
    checks.expect('scoring never received it', absentScore.status === 404, `scoring answered ${absentScore.status}`);
    const flip = await ctx.platform.call('GET', `/api/scanning/sheets/${serialFor(flipFlop.rollNo, flipFlop.shift)}`, undefined, ctx.controller);
    checks.expect('the newest record wins regardless of arrival order', flip.release === 'RELEASED', `release ${flip.release}`);

    // A stale "present" re-sent once more much later still changes nothing.
    const again = await ctx.platform.call('POST', '/api/scanning/attendance', { centreCode: offline, records: [records[3]] }, hub);
    checks.expect('a repeated stale record is ignored', again.applied === 0);
    return {};
  },
};
