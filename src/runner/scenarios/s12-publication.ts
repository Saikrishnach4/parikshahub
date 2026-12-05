// Scenario 12: results go live at the announced minute, for everyone at once.
// Lookups keep working at peak even with the scoring services stopped.
import type { Scenario } from '../scenario';
import { dockerAvailable, startServices, stopServices } from '../docker';
import { advanceClock, clockNow, closeShifts, lookupResult, parallel, publishKeys, sleep, stageRevision, throughExamDay, waitFor, waitReadyToPublish } from '../steps';
import { revisedKey } from '../world';

const SCORING = ['scoring', 'scoring-worker', 'pipeline-worker'];

export const scenario12: Scenario = {
  id: 12,
  title: 'Results live at the minute for everyone; lookups work with scoring stopped',
  defaultSize: 3000,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    await closeShifts(ctx);
    await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
    await publishKeys(ctx, 'FINAL', (s) => revisedKey(ctx.world, s), 'final key');
    await waitReadyToPublish(ctx);
    const staged = await stageRevision(ctx, 'First publication', 30 * 60_000);
    const writers = new Set(day.sheets.map((s) => s.rollNo));
    const people = ctx.world.applicants.filter((a) => writers.has(a.rollNo));

    const early = await Promise.all(people.slice(0, 200).map((a) => lookupResult(ctx, a)));
    checks.expect('nothing visible before the minute', early.every((r) => r.status === 404 && r.body.error === 'not_published'), `${early.filter((r) => r.status === 200).length} visible early`);

    const canStop = await dockerAvailable();
    if (canStop) {
      await stopServices(SCORING);
      const down = await ctx.platform.try('GET', '/api/scoring/readiness', undefined, ctx.controller);
      checks.expect('scoring really is stopped', down.status >= 500, `scoring answered ${down.status}`);
    } else {
      checks.expect('scoring services stopped (needs the Docker socket in the runner)', false, 'Docker socket not available');
    }

    // Move to one second before the minute: still hidden. Then past it: everyone at once.
    const now = await clockNow(ctx);
    await advanceClock(ctx, staged.publishAt.getTime() - now.getTime() - 3000);
    const justBefore = await Promise.all(people.slice(0, 100).map((a) => lookupResult(ctx, a)));
    checks.expect('still hidden seconds before the minute', justBefore.every((r) => r.status === 404));
    await advanceClock(ctx, 4000);

    const started = Date.now();
    let ok = 0;
    let failed = 0;
    const latencies: number[] = [];
    await parallel(people, 64, async (a) => {
      const t = Date.now();
      const r = await lookupResult(ctx, a);
      latencies.push(Date.now() - t);
      if (r.status === 200 && r.body.current?.revisionNo === staged.revisionNo) ok += 1;
      else failed += 1;
    });
    latencies.sort((x, y) => x - y);
    const seconds = (Date.now() - started) / 1000;
    checks.expect('every candidate sees the result right after the minute, with scoring down', ok === people.length && failed === 0, `${ok} ok, ${failed} failed, ${(people.length / seconds).toFixed(0)} lookups/s, p99 ${latencies[Math.floor(latencies.length * 0.99)]} ms`);

    if (canStop) {
      await startServices(SCORING);
      await waitFor('scoring to come back', async () => (await ctx.platform.try('GET', '/api/scoring/readiness', undefined, ctx.controller)).status === 200, 120_000, 1000);
      await sleep(2000);
    }
    return {};
  },
};
