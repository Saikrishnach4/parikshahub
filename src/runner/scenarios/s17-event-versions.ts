// Scenario 17: one event type (scan.sheet-read) changes shape. An old ingest
// worker (v1: a responses string) and a new one (v2: an answers array) run side
// by side; scoring reads both, and a version it does not know yet is parked, not crashed on.
import { randomUUID } from 'node:crypto';
import { Events } from '../../contracts/events';
import { Broker } from '../../lib/broker';
import { env } from '../../lib/config';
import { scoreSheet } from '../../services/scoring/marking';
import type { Scenario } from '../scenario';
import { lookupResult, throughExamDay, throughFirstResult, waitFor } from '../steps';
import { answersFor, revisedKey } from '../world';

export const scenario17: Scenario = {
  id: 17,
  title: 'Event shape change: v1 and v2 producers side by side; unknown v3 parked',
  defaultSize: 1200,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    const check = await ctx.platform.call('GET', '/api/scoring/admin/check', undefined, ctx.controller);
    checks.expect('scoring received both shapes', check.sheetReadVersions.v1 > 0 && check.sheetReadVersions.v2 > 0, JSON.stringify(check.sheetReadVersions));
    checks.expect('every sheet arrived exactly once', check.sheets === day.sheets.length);

    // A producer from the future sends v3. Scoring must park it and carry on.
    const broker = await Broker.connect(env('RABBIT_URL', 'amqp://ph:ph@localhost:5672'));
    const parkedBefore = await broker.depth('scoring.events.parked');
    await broker.publishEvent({ messageId: randomUUID(), type: Events.SheetRead, version: 3, occurredAt: new Date().toISOString(), producer: 'scanning-next', traceId: randomUUID(), payload: { sheetId: 'future', format: 'v3' } });
    await broker.confirm();
    await waitFor('the v3 message to be parked', async () => (await broker.depth('scoring.events.parked')) > parkedBefore, 60_000, 500);
    checks.expect('an unknown future version is parked for later, not dropped or crashed on', true);
    await broker.close();

    const staged = await throughFirstResult(ctx);
    let right = 0;
    const byRoll = new Map(ctx.world.applicants.map((a) => [a.rollNo, a]));
    const sample = day.sheets.slice(0, 60);
    for (const sheet of sample) {
      const a = byRoll.get(sheet.rollNo)!;
      const r = await lookupResult(ctx, a);
      if (r.body.current?.entry?.raw === scoreSheet(answersFor(ctx.world, a.applicantId, sheet.shift), revisedKey(ctx.world, sheet.shift)).raw) right += 1;
    }
    checks.expect('marks are identical whichever version carried the sheet', right === sample.length, `${right}/${sample.length}; revision ${staged.revisionNo}`);
    return {};
  },
};
