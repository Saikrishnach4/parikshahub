// Scenario 5: a candidate updates their photo after their card was generated.
// Only their card is regenerated, and it jumps ahead of the bulk run.
import type { Scenario } from '../scenario';
import { admitProgress, candidateToken, cardHistory, count, registerApplicants, resetAll, runAllocation, settleAllFees, setupBoard, waitAdmitCardsDone, waitFor } from '../steps';

export const scenario5: Scenario = {
  id: 5,
  title: 'Photo updated mid bulk run: only that card regenerated, ahead of the queue',
  defaultSize: 3000,
  async run(ctx, checks) {
    await resetAll(ctx);
    await setupBoard(ctx);
    await registerApplicants(ctx);
    await settleAllFees(ctx);
    const run = await runAllocation(ctx);
    // Slow the bulk run down so it is still going when the photo changes.
    await ctx.platform.call('POST', '/api/exam/admin/chaos', { worker: 'admit-cards', slowMsPerJob: 400 }, ctx.controller);
    await ctx.platform.call('POST', '/api/exam/admit-cards/generate', {}, ctx.controller);
    const firstReady = await waitFor('some cards to be ready', async () => {
      for (const a of ctx.world.applicants.slice(0, 200)) {
        const h = await cardHistory(ctx, a.applicantId);
        if (h.some((c) => c.status === 'READY')) return { a, card: h.find((c) => c.status === 'READY')! };
      }
      return undefined;
    }, 120_000, 1000);

    const token = await candidateToken(ctx, firstReady.a);
    const photo = Buffer.from('fake-photo-bytes-for-a-generated-test-candidate').toString('base64');
    await ctx.platform.call('PUT', `/api/registration/applicants/${firstReady.a.applicantId}/photo`, { imageBase64: photo }, token);

    const regenerated = await waitFor('the new card to be ready', async () => {
      const h = await cardHistory(ctx, firstReady.a.applicantId);
      const v2 = h.find((c) => c.version === 2 && c.status === 'READY');
      return v2 ? { v2, progress: await admitProgress(ctx) } : undefined;
    }, 120_000, 250);
    checks.expect('the new card was ready while the bulk run was still going', count(regenerated.progress, 'PENDING') > 0, `${count(regenerated.progress, 'PENDING')} bulk cards still pending`);

    await ctx.platform.call('POST', '/api/exam/admin/chaos', { worker: 'admit-cards', slowMsPerJob: 0 }, ctx.controller);
    await waitAdmitCardsDone(ctx);
    const done = await admitProgress(ctx);
    checks.expect('only that one card was regenerated', count(done, 'SUPERSEDED') === 1 && count(done, 'READY') === run.allocated, `${count(done, 'SUPERSEDED')} superseded, ${count(done, 'READY')} ready`);
    const old = await ctx.platform.try('GET', `/api/lookup/verify/${firstReady.card.id}`);
    const fresh = await ctx.platform.try('GET', `/api/lookup/verify/${regenerated.v2.id}`);
    checks.expect('old card verifies invalid, new card valid', old.body.valid === false && fresh.body.valid === true, `${old.body.status} / ${fresh.body.status}`);
    return { supersededCards: [firstReady.card.id] };
  },
};
