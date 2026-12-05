// Scenario 13: result SMS through a vendor limited to 100 a second that silently
// drops 2%. Candidates not reached are found and reached another way, and nobody
// gets a duplicate. (Scaled from 9 lakh; the rate limit and drop rate are real.)
import type { Scenario } from '../scenario';
import { notificationCheck, throughExamDay, throughFirstResult, waitEveryoneNotified, waitFor } from '../steps';

export const scenario13: Scenario = {
  id: 13,
  title: 'SMS at 100/s with 2% silent drops: unreached found, reached on WhatsApp, no duplicates',
  defaultSize: 3000,
  async run(ctx, checks) {
    const day = await throughExamDay(ctx);
    const staged = await throughFirstResult(ctx);
    const ref = `RESULT:r${staged.revisionNo}`;
    const expected = day.sheets.length;
    const started = Date.now();
    await waitFor('every result SMS to be sent', async () => {
      const c = await notificationCheck(ctx, ref);
      const waiting = c.byStatus.filter((s) => s.channel === 'SMS' && ['SCHEDULED', 'QUEUED'].includes(s.status)).reduce((n, s) => n + s.n, 0);
      return c.candidates >= expected && waiting === 0;
    }, 900_000, 1000);
    const seconds = (Date.now() - started) / 1000;
    const sms = await ctx.sims.sms.call('GET', '/ledger');
    checks.expect('the vendor limit was respected', sms.accepted / seconds <= 110, `${sms.accepted} SMS in ${seconds.toFixed(1)} s = ${(sms.accepted / seconds).toFixed(0)}/s; ${sms.rejectedRate} rate rejections retried`);
    checks.expect('the vendor silently dropped some', sms.dropped > 0, `${sms.dropped} dropped (${((100 * sms.dropped) / sms.accepted).toFixed(1)}%)`);

    const final = await waitEveryoneNotified(ctx, ref, expected);
    const wa = await ctx.sims.whatsapp.call('GET', '/ledger');
    checks.expect('everyone unreached by SMS was reached on WhatsApp', final.delivered_somewhere === expected && wa.accepted >= sms.dropped, `${wa.accepted} WhatsApp fallbacks for ${sms.dropped} dropped SMS`);
    checks.expect('only unconfirmed SMS fell back (no blanket resend)', wa.accepted <= sms.dropped + Math.ceil(expected * 0.01), `${wa.accepted} WhatsApp messages`);
    return { notificationRefs: [ref] };
  },
};
