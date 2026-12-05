// Scenario 7: a hub's upload breaks half-way, then resumes. Another hub uploads
// the same batch twice. Every sheet is stored once and scored once.
import { uploadBatch } from '../../simulators/hub-client';
import type { Scenario } from '../scenario';
import { DEMO_PASSWORD, examDay, registerApplicants, resetAll, runAllocation, scanCheck, settleAllFees, setupBoard, waitIngested } from '../steps';

export const scenario7: Scenario = {
  id: 7,
  title: 'Upload breaks and resumes; another hub uploads the same batch twice',
  defaultSize: 1200,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    await runAllocation(ctx);

    let broken = '';
    const day = await examDay(ctx, {
      faultsFor: (batchId) => {
        if (broken === '') broken = batchId;
        return batchId === broken ? { breakAfter: 20, tornUploads: [] } : {};
      },
    });
    const brokenSheets = day.batches.get(broken)!;
    const hub = await ctx.platform.login('hub-H01', DEMO_PASSWORD());
    const otherHub = await ctx.platform.login('hub-H02', DEMO_PASSWORD());

    const beforeResume = await ctx.platform.call('GET', `/api/scanning/batches/${broken}`, undefined, hub);
    checks.expect('the broken batch reports what is missing', beforeResume.missing.length === brokenSheets.length - Math.min(20, brokenSheets.length), `${beforeResume.missing.length} missing of ${brokenSheets.length}`);
    // Resume, with one torn (truncated) upload on the way.
    const resumed = await uploadBatch(ctx.platform, hub, broken, brokenSheets, ctx.world.questions, { tornUploads: [beforeResume.missing[0]] });
    checks.expect('resume sends only the missing sheets', resumed.uploaded === beforeResume.missing.length && resumed.missingAfter === 0, JSON.stringify(resumed.outcomes));
    checks.expect('a torn upload is refused, then accepted on retry', (resumed.outcomes.torn_422 ?? 0) === 1);

    // Another hub uploads a complete batch twice, sending every sheet each time.
    const [dupId, dupSheets] = [...day.batches.entries()].find(([id]) => id !== broken)!;
    const firstDup = await uploadBatch(ctx.platform, otherHub, dupId, dupSheets, ctx.world.questions, { forceAll: true });
    const secondDup = await uploadBatch(ctx.platform, otherHub, dupId, dupSheets, ctx.world.questions, { forceAll: true });
    checks.expect('re-uploads are recognised as duplicates', (firstDup.outcomes.DUPLICATE ?? 0) === dupSheets.length && (secondDup.outcomes.DUPLICATE ?? 0) === dupSheets.length);

    const scan = await waitIngested(ctx, day.sheets.length);
    checks.expect('every sheet stored exactly once', scan.sheets === day.sheets.length && scan.lostSerials.length === 0, `${scan.sheets} sheets for ${day.sheets.length} written`);
    const final = await scanCheck(ctx);
    checks.expect('duplicates absorbed, not stored', final.duplicate_uploads >= 2 * dupSheets.length, `${final.duplicate_uploads} duplicate uploads`);
    const scoring = await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller);
    checks.expect('scoring holds each sheet once', scoring.sheets === day.sheets.length && scoring.duplicateApplicants.length === 0, `${scoring.sheets} in scoring`);
    return {};
  },
};
