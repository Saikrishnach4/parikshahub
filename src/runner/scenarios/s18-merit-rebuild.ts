// Scenario 18: the merit list is deleted. It is rebuilt from the system's own
// history and matches the published one exactly.
import type { Scenario } from '../scenario';
import { lookupResult, throughExamDay, throughFirstResult } from '../steps';

export const scenario18: Scenario = {
  id: 18,
  title: 'Merit list deleted, rebuilt from history, identical to the published one',
  defaultSize: 1200,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    const staged = await throughFirstResult(ctx);
    const before = await ctx.platform.call('GET', `/api/scoring/revisions/${staged.revisionNo}/merit?limit=100000`, undefined, ctx.controller);
    const deleted = await ctx.platform.call('DELETE', `/api/scoring/revisions/${staged.revisionNo}/merit`, undefined, ctx.controller);
    checks.expect('the merit list is gone', deleted.deleted === before.total, `${deleted.deleted} entries deleted`);
    const empty = await ctx.platform.call('GET', `/api/scoring/revisions/${staged.revisionNo}/merit`, undefined, ctx.controller);
    checks.expect('nothing left', empty.total === 0);

    const rebuilt = await ctx.platform.call('POST', `/api/scoring/revisions/${staged.revisionNo}/rebuild`, {}, ctx.controller);
    checks.expect('the rebuild hashes to the published snapshot', rebuilt.match === true, `${rebuilt.actual.slice(0, 12)} vs published ${rebuilt.expected.slice(0, 12)}`);
    const after = await ctx.platform.call('GET', `/api/scoring/revisions/${staged.revisionNo}/merit?limit=100000`, undefined, ctx.controller);
    const canon = (list: any[]) => JSON.stringify(list.map((e) => [e.rollNo, e.rank, e.normalised, e.selectedFor]));
    checks.expect('every entry identical, in the same order', after.total === before.total && canon(after.entries) === canon(before.entries), `${after.total} entries`);

    // And it matches what candidates actually saw (the lookup's independent copy).
    let same = 0;
    const byRoll = new Map(after.entries.map((e: any) => [e.rollNo, e]));
    const people = ctx.world.applicants.filter((a) => day.sheets.some((s) => s.rollNo === a.rollNo)).slice(0, 60);
    for (const a of people) {
      const r = await lookupResult(ctx, a);
      const mine = byRoll.get(a.rollNo) as any;
      if (mine && r.body.current?.entry?.rank === mine.rank && r.body.current.entry.normalised === mine.normalised) same += 1;
    }
    checks.expect('matches the published results candidates see', same === people.length, `${same}/${people.length}`);
    return {};
  },
};
