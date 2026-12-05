// Scenario 2: allocation for every fee-settled applicant. No centre overfilled,
// every accessibility need met, and running it again gives an identical result.
import type { Scenario } from '../scenario';
import { allocationCheck, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard } from '../steps';

export const scenario2: Scenario = {
  id: 2,
  title: 'Allocation: no overfill, accessibility met, identical on re-run',
  defaultSize: 3000,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    const committed = await runAllocation(ctx);
    checks.expect('allocation committed', committed.status === 'COMMITTED', `${committed.allocated} seated, ${committed.unallocated} unallocated`);
    checks.expect('nobody left without a seat', committed.unallocated === 0);

    const check = await allocationCheck(ctx);
    checks.expect('no slot over capacity', check.overfilled.length === 0);
    checks.expect('every ground-floor and scribe need met', check.accessibilityMisses === 0 && check.scribeOver.length === 0, `${check.accessibilityMisses} misses`);
    const needs = ctx.world.applicants.filter((a) => a.needsGroundFloor || a.needsScribe).length;
    checks.expect('the data really contains accessibility needs', needs > 0, `${needs} applicants with needs`);

    const again = await runAllocation(ctx, true);
    checks.expect('a second run on the same data gives the same hash', again.outputHash === committed.outputHash, `${String(again.outputHash).slice(0, 12)} vs ${String(committed.outputHash).slice(0, 12)}`);
    checks.expect('the same input hash too', again.inputHash === committed.inputHash);
    return {};
  },
};
