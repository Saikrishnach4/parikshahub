// Scenario 3: a centre cancels three days before the exam. Its candidates are
// moved without disturbing anyone else, their admit cards are reissued, the old
// cards show as invalid, and each is notified once.
import type { Scenario } from '../scenario';
import { allSeats, cardHistory, notificationCheck, parallel, throughAdmitCards, waitAdmitCardsDone, waitEveryoneNotified, waitFor } from '../steps';

export const scenario3: Scenario = {
  id: 3,
  title: 'Centre cancelled: move only its candidates, reissue cards, notify once',
  defaultSize: 3000,
  async run(ctx, checks) {
    await throughAdmitCards(ctx);
    const before = await allSeats(ctx);
    const perCentre = new Map<string, number>();
    for (const s of before) perCentre.set(s.centreId, (perCentre.get(s.centreId) ?? 0) + 1);
    const [centreId, affectedCount] = [...perCentre.entries()].sort((a, b) => b[1] - a[1])[0];
    const affected = before.filter((s) => s.centreId === centreId);
    const oldCards = new Map<string, string>();
    await parallel(affected, 10, async (s) => {
      const history = await cardHistory(ctx, s.applicantId);
      oldCards.set(s.applicantId, history.find((c) => c.status === 'READY')!.id);
    });

    const run = await ctx.platform.call('POST', `/api/exam/centres/${centreId}/cancel`, { reason: 'Venue flooded, three days before the exam' }, ctx.controller);
    const done = await waitFor('relocation to commit', async () => {
      const r = await ctx.platform.call('GET', `/api/exam/allocation/runs/${run.id}`, undefined, ctx.controller);
      if (r.status === 'FAILED') throw new Error(r.error);
      return r.status === 'COMMITTED' ? r : undefined;
    }, 300_000, 1000);
    checks.expect('all candidates of the centre moved', done.moved === affectedCount && done.unallocated === 0, `${done.moved} moved of ${affectedCount}`);

    const after = await allSeats(ctx);
    const afterById = new Map(after.map((s) => [s.applicantId, s]));
    const disturbed = before.filter((s) => s.centreId !== centreId).filter((s) => {
      const now = afterById.get(s.applicantId)!;
      return now.centreId !== s.centreId || now.shift !== s.shift || now.seatNo !== s.seatNo;
    });
    checks.expect('nobody else was disturbed', disturbed.length === 0, `${disturbed.length} others moved`);
    const keptShift = affected.filter((s) => afterById.get(s.applicantId)!.shift === s.shift).length;
    checks.expect('moved candidates keep their shift where possible', keptShift / affectedCount > 0.9, `${keptShift}/${affectedCount} kept their shift`);

    await waitAdmitCardsDone(ctx);
    const newCards: string[] = [];
    let reissued = 0;
    await parallel(affected, 10, async (s) => {
      const history = await cardHistory(ctx, s.applicantId);
      const current = history.find((c) => c.status === 'READY');
      if (current && current.version === 2 && current.id !== oldCards.get(s.applicantId)) reissued += 1;
      if (current) newCards.push(current.id);
    });
    checks.expect('every moved candidate has a reissued card (version 2)', reissued === affectedCount, `${reissued}/${affectedCount}`);
    const sampleOld = [...oldCards.values()].slice(0, 25);

    // Each moved candidate gets exactly one message for their new card.
    let notified = 0;
    for (const cardId of newCards.slice(0, 50)) {
      const c = await waitEveryoneNotified(ctx, `ADMIT:${cardId}`, 1, 300_000);
      if (c.delivered_somewhere === 1) notified += 1;
    }
    const sampleCheck = await notificationCheck(ctx, `ADMIT:${newCards[0]}`);
    checks.expect('moved candidates notified of the new card', notified === Math.min(50, newCards.length), `${notified} of ${Math.min(50, newCards.length)} sampled reached; ${JSON.stringify(sampleCheck.byStatus)}`);
    return { supersededCards: sampleOld, notificationRefs: newCards.slice(0, 50).map((id) => `ADMIT:${id}`) };
  },
};
