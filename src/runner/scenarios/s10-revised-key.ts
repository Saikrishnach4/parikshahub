// Scenario 10: the revised key changes 3 answers and drops 1 question. Every
// affected sheet is re-scored, normalisation is recomputed, and each candidate
// can see why their marks changed.
import { explainChange, scoreSheet } from '../../services/scoring/marking';
import type { Scenario } from '../scenario';
import { closeShifts, lookupResult, publishKeys, readiness, throughExamDay, waitFor, waitReadyToPublish, stageRevision, advanceClock, clockNow } from '../steps';
import { answersFor, revisedKey } from '../world';

export const scenario10: Scenario = {
  id: 10,
  title: 'Revised key (3 answers changed, 1 dropped): re-score, re-normalise, explain',
  defaultSize: 1200,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    await closeShifts(ctx);
    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
    await waitFor('provisional scoring to finish', async () => {
      const runs = await ctx.platform.call<any[]>('GET', '/api/scoring/runs', undefined, ctx.controller);
      return runs.length >= 3 && runs.every((r) => r.status === 'DONE');
    }, 300_000, 1000);
    const early = await readiness(ctx);
    checks.expect('results cannot be published on a provisional key', !early.ready, early.blockers[0] ?? '');

    const sample = ctx.world.applicants.slice(0, 40);
    const tokenOf = new Map<string, string>();
    for (const a of sample) tokenOf.set(a.applicantId, await ctx.platform.login(a.rollNo, a.dob));
    const provisionalRaw = new Map<string, number>();
    for (const a of sample) {
      const r = await ctx.platform.try('GET', `/api/scoring/candidates/${a.applicantId}/response-sheet`, undefined, tokenOf.get(a.applicantId));
      if (r.status === 200) provisionalRaw.set(a.applicantId, r.body.raw);
    }

    await publishKeys(ctx, 'FINAL', (s) => revisedKey(ctx.world, s), 'final key: 3 answers corrected, question 9 dropped');
    const ready = await waitReadyToPublish(ctx);
    checks.expect('every sheet re-scored against the final key', ready.ready);
    const norms = await ctx.platform.call<any[]>('GET', '/api/scoring/normalisations', undefined, ctx.controller);
    // Normalisation only ever runs on final-key scores (invariant 6), so the final key triggers a fresh version.
    checks.expect('normalisation recomputed on the final key', norms.length >= 1 && Object.entries(ready.finalKeyIds).every(([shift, id]) => norms.at(-1).keyIds[shift] === id), `${norms.length} version(s), latest on final keys`);

    const staged = await stageRevision(ctx, 'First publication');
    await advanceClock(ctx, staged.publishAt.getTime() - (await clockNow(ctx)).getTime() + 1000);

    let explained = 0;
    let rawMatches = 0;
    let changed = 0;
    const sheetOf = new Map(day.sheets.map((s) => [s.rollNo, s]));
    for (const a of sample) {
      const sheet = sheetOf.get(a.rollNo);
      if (!sheet) continue;
      const r = await lookupResult(ctx, a);
      const entry = r.body.current?.entry;
      if (!entry) continue;
      const answers = answersFor(ctx.world, a.applicantId, sheet.shift);
      const expected = scoreSheet(answers, revisedKey(ctx.world, sheet.shift));
      if (entry.raw === expected.raw) rawMatches += 1;
      const why = explainChange(answers, ctx.world.provisionalKeys[sheet.shift], revisedKey(ctx.world, sheet.shift));
      const summary = (list: Array<{ q: number; deltaMarks: number }>) => list.map((c) => `${c.q}:${c.deltaMarks}`).join(',');
      if (summary(entry.changesFromProvisionalKey) === summary(why)) explained += 1;
      if (provisionalRaw.has(a.applicantId) && provisionalRaw.get(a.applicantId) !== entry.raw) changed += 1;
    }
    const seen = sample.filter((a) => sheetOf.has(a.rollNo)).length;
    checks.expect('published raw marks match an independent re-mark', rawMatches === seen, `${rawMatches}/${seen}`);
    checks.expect('each candidate sees which questions changed their marks', explained === seen, `${explained}/${seen}`);
    checks.expect('the key change really moved marks', changed > 0, `${changed} of ${seen} sampled candidates changed`);
    return { notificationRefs: [] };
  },
};
