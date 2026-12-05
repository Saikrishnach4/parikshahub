// Scenario 11: a scoring worker crashes half-way through a big re-scoring run.
import { scoreSheet } from '../../services/scoring/marking';
import type { Scenario } from '../scenario';
import { closeShifts, lookupResult, publishKeys, stageRevision, advanceClock, clockNow, throughExamDay, waitFor, waitReadyToPublish } from '../steps';
import { answersFor, revisedKey } from '../world';

export const scenario11: Scenario = {
  id: 11,
  title: 'Scoring worker crashes half-way through re-scoring',
  defaultSize: 3000,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    await closeShifts(ctx);
    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
    await waitFor('provisional scoring to finish', async () => {
      const runs = await ctx.platform.call<any[]>('GET', '/api/scoring/runs', undefined, ctx.controller);
      return runs.length >= 3 && runs.every((r) => r.status === 'DONE');
    }, 300_000, 1000);

    const chunksPerShift = Math.ceil(day.sheets.length / 3 / Number(process.env.SCORING_CHUNK_SIZE ?? 100));
    await ctx.platform.call('POST', '/api/scoring/admin/chaos', { crashAfterChunks: Math.max(1, Math.floor((chunksPerShift * 3) / 2)) }, ctx.controller);
    await publishKeys(ctx, 'FINAL', (s) => revisedKey(ctx.world, s), 'final key');
    const crashed = await waitFor('the scoring worker to crash', async () => {
      const c = await ctx.platform.call('GET', '/api/scoring/admin/chaos', undefined, ctx.controller);
      return c.crashes > 0 ? c : undefined;
    }, 300_000, 500);
    checks.expect('the worker really crashed mid-run', crashed.crashes >= 1);

    const ready = await waitReadyToPublish(ctx);
    checks.expect('re-scoring completed after the crash', ready.ready, ready.blockers.join('; '));
    const runs = await ctx.platform.call<any[]>('GET', '/api/scoring/runs', undefined, ctx.controller);
    checks.expect('every run finished exactly once', runs.every((r) => r.status === 'DONE'), runs.map((r) => `${r.status}`).join(','));
    const check = await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller);
    checks.expect('no sheet scored twice for one key', check.duplicateScores === 0, `${check.duplicateScores} duplicate scores`);

    const staged = await stageRevision(ctx, 'First publication');
    await advanceClock(ctx, staged.publishAt.getTime() - (await clockNow(ctx)).getTime() + 1000);
    let ok = 0;
    const sample = day.sheets.slice(0, 40);
    const byRoll = new Map(ctx.world.applicants.map((a) => [a.rollNo, a]));
    for (const sheet of sample) {
      const a = byRoll.get(sheet.rollNo)!;
      const r = await lookupResult(ctx, a);
      const expected = scoreSheet(answersFor(ctx.world, a.applicantId, sheet.shift), revisedKey(ctx.world, sheet.shift)).raw;
      if (r.body.current?.entry?.raw === expected) ok += 1;
    }
    checks.expect('published marks are right after the crash', ok === sample.length, `${ok}/${sample.length} match an independent re-mark`);
    return {};
  },
};
