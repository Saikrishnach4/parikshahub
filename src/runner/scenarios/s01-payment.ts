// Scenario 1: an applicant pays; the gateway times out, then sends the success
// callback twice, one of them an hour late.
import type { Scenario } from '../scenario';
import { advanceClock, candidateToken, registerApplicants, resetAll, setupBoard, sleep, waitFor } from '../steps';

export const scenario1: Scenario = {
  id: 1,
  title: 'Gateway times out, then the success callback arrives twice (once an hour late)',
  defaultSize: 50,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    const payer = ctx.world.applicants.find((a) => !a.feeWaiver)!;
    const token = await candidateToken(ctx, payer);
    await ctx.sims.gateway.faults({ createTimeoutRate: 1, duplicateCallbacks: 1, lateCallbackDelayMs: 3600_000 });
    const first = await waitFor('payments to know the applicant', async () => {
      const r = await ctx.platform.try('POST', `/api/payments/exam-fee/${payer.applicantId}/pay`, {}, token);
      return r.status === 404 ? undefined : r.body;
    }, 30_000);
    checks.expect('gateway timeout is reported as CHECKING, not failed', first.status === 'CHECKING', `status ${first.status}`);
    const again = await ctx.platform.call('POST', `/api/payments/exam-fee/${payer.applicantId}/pay`, {}, token);
    checks.expect('pressing Pay again reuses the same attempt', again.attemptId === first.attemptId, `${first.attemptId} vs ${again.attemptId}`);
    await ctx.sims.gateway.faults({ createTimeoutRate: 0 });

    // The reconciler asks the gateway by our reference and learns the checkout URL.
    await advanceClock(ctx, 15_000);
    const pending = await waitFor('the reconciler to find the payment the gateway created', async () => {
      const r = await ctx.platform.call('POST', `/api/payments/exam-fee/${payer.applicantId}/pay`, {}, token);
      return r.status === 'PENDING' && r.checkoutUrl ? r : undefined;
    }, 60_000, 1000);
    checks.expect('still the same attempt after reconciliation', pending.attemptId === first.attemptId);
    const paymentId = pending.checkoutUrl.split('/').pop();
    await ctx.sims.gateway.call('POST', `/payments/${paymentId}/complete`, { outcome: 'success' });

    await waitFor('the fee to be settled', async () => {
      const r = await ctx.platform.call('GET', `/api/payments/exam-fee/${payer.applicantId}`, undefined, token);
      return r.order?.status === 'PAID';
    }, 30_000);
    await sleep(1000);
    await advanceClock(ctx, 3600_000 + 5000); // the late callback fires
    await waitFor('the late callback to arrive', async () => {
      const l = await ctx.sims.gateway.call('GET', '/ledger');
      return l.delayedPending === 0;
    }, 30_000);
    await sleep(2000);

    const after = await ctx.platform.call('POST', `/api/payments/exam-fee/${payer.applicantId}/pay`, {}, token);
    checks.expect('paying after success says already settled', after.status === 'PAID', `status ${after.status}`);
    const ledger = await ctx.sims.gateway.call('GET', '/ledger');
    const captured = ledger.payments.filter((p: any) => p.status === 'CAPTURED');
    checks.expect('the gateway captured exactly one payment', captured.length === 1, `${captured.length} captured`);
    checks.expect('three callbacks were delivered (two now, one late)', ledger.callbacksSent >= 3, `${ledger.callbacksSent} sent`);
    const summary = await ctx.platform.call('GET', '/api/payments/admin/summary', undefined, ctx.controller);
    checks.expect('payments recorded one paid fee and every callback', summary.fees_paid === 1 && summary.callbacks_received >= 3, JSON.stringify(summary));
    await waitFor('exam to see the fee settled', async () => {
      const s = await ctx.platform.call('GET', '/api/exam/candidates/summary', undefined, ctx.controller);
      return s.fee_settled >= 1;
    });
    const exam = await ctx.platform.call('GET', '/api/exam/candidates/summary', undefined, ctx.controller);
    checks.expect('exam received the fee-settled event once', exam.fee_settled === 1, `fee_settled ${exam.fee_settled}`);
    return {};
  },
};
