// Scenario 9: objections are filed and paid for (scaled from 12,000). Upheld
// ones are refunded exactly once, even with duplicate callbacks and refund timeouts.
import type { Scenario } from '../scenario';
import { candidateToken, clockNow, closeShifts, parallel, publishKeys, throughExamDay, waitFor } from '../steps';

const UPHELD = [5, 17, 42]; // the provisional key's deliberate mistakes
const REJECTED = 3;

export const scenario9: Scenario = {
  id: 9,
  title: 'Objections filed and paid; upheld ones refunded exactly once',
  defaultSize: 1200,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    await closeShifts(ctx);
    const deadline = new Date((await clockNow(ctx)).getTime() + 2 * 24 * 3600_000).toISOString();
    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key', deadline);
    await ctx.sims.gateway.faults({ duplicateCallbacks: 2, refundTimeoutRate: 0.15 });

    const objectors = ctx.world.applicants.filter((a) => day.sheets.some((s) => s.rollNo === a.rollNo)).slice(0, Math.max(50, Math.floor(ctx.world.size / 4)));
    const upheldIds: string[] = [];
    const rejectedIds: string[] = [];
    const questions = (i: number) => [UPHELD[i % 3], REJECTED];
    await parallel(objectors.map((a, i) => ({ a, i })), 12, async ({ a, i }) => {
      const token = await candidateToken(ctx, a);
      for (const q of questions(i)) {
        const objection = await ctx.platform.call('POST', '/api/scoring/objections', { question: q, claim: `Option for question ${q} is wrong`, proposed: ['A'] }, token);
        (q === REJECTED ? rejectedIds : upheldIds).push(objection.id);
        const pay = await waitFor('payments to open the objection order', async () => {
          const r = await ctx.platform.try('POST', `/api/payments/objections/${objection.id}/pay`, {}, token);
          return r.status === 404 ? undefined : r.body;
        }, 60_000, 300);
        if (pay.checkoutUrl) await ctx.sims.gateway.call('POST', `/payments/${pay.checkoutUrl.split('/').pop()}/complete`, { outcome: 'success' });
      }
    });
    const total = upheldIds.length + rejectedIds.length;
    ctx.log(`${total} objections filed and paid`);

    await waitFor('every objection to be marked paid', async () => {
      const summary = await ctx.platform.call<any[]>('GET', '/api/scoring/objections/summary', undefined, ctx.controller);
      return summary.filter((r) => r.status === 'PAID').reduce((n, r) => n + r.n, 0) === total;
    }, 300_000, 1000);

    for (const shift of [1, 2, 3]) {
      for (const q of UPHELD) await ctx.platform.call('POST', '/api/scoring/objections/decide', { shift, question: q, upheld: true }, ctx.expert);
      await ctx.platform.call('POST', '/api/scoring/objections/decide', { shift, question: REJECTED, upheld: false }, ctx.expert);
    }

    const summary = await waitFor('every upheld objection to be refunded', async () => {
      const s = await ctx.platform.call('GET', '/api/payments/admin/summary', undefined, ctx.controller);
      return s.refunds_completed >= upheldIds.length ? s : undefined;
    }, 900_000, 2000);
    checks.expect('one refund per upheld objection', summary.refunds === upheldIds.length && summary.refunds_completed === upheldIds.length, JSON.stringify(summary));
    const ledger = await ctx.sims.gateway.call('GET', '/ledger');
    checks.expect('the gateway made exactly that many refunds', ledger.refunds.length === upheldIds.length, `${ledger.refunds.length} at the gateway for ${upheldIds.length} upheld`);
    const refunded = await waitFor('scoring to record the refunds', async () => {
      const rows = await ctx.platform.call<any[]>('GET', '/api/scoring/objections/summary', undefined, ctx.controller);
      const n = rows.filter((r) => r.status === 'UPHELD' && r.refunded).reduce((m, r) => m + r.n, 0);
      return n === upheldIds.length ? n : undefined;
    }, 120_000, 1000);
    checks.expect('candidates see their refund', refunded === upheldIds.length);
    await ctx.sims.gateway.faults({ duplicateCallbacks: 0, refundTimeoutRate: 0 });
    return { upheldObjections: upheldIds, rejectedObjections: rejectedIds };
  },
};
