// SMS / WhatsApp vendor simulator (CHANNEL=sms or CHANNEL=whatsapp).
// SMS: 100 messages a second, silently drops about 2%, quick delivery receipts.
// WhatsApp: more reliable, more expensive, receipts arrive late.
import { randomUUID } from 'node:crypto';
import { env } from '../lib/config';
import { finish, listen } from '../lib/http';
import { createSimulator } from './common';

const channel = env('CHANNEL', 'sms');

const defaults =
  channel === 'sms'
    ? { ratePerSec: 100, dropRate: 0.02, receiptDelayMs: 1000, outage: false, costPaise: 15 }
    : { ratePerSec: 1000, dropRate: 0, receiptDelayMs: 20000, outage: false, costPaise: 80 };

interface Sent {
  vendorMessageId: string;
  to: string;
  ref: string;
  dropped: boolean;
}

const byClientId = new Map<string, Sent>();
/** ref -> phone -> number of times actually delivered to that phone. */
const deliveries = new Map<string, Map<string, number>>();
const stats = { accepted: 0, dropped: 0, rejectedRate: 0, rejectedOutage: 0, duplicateRequests: 0, receiptsSent: 0, costPaise: 0 };
let tokens = 0;
let lastRefill = Date.now();

function takeToken(ratePerSec: number): boolean {
  const now = Date.now();
  tokens = Math.min(ratePerSec, tokens + ((now - lastRefill) / 1000) * ratePerSec);
  lastRefill = now;
  if (tokens < 1) return false;
  tokens -= 1;
  return true;
}

async function main() {
  const sim = await createSimulator(defaults, () => {
    byClientId.clear();
    deliveries.clear();
    Object.keys(stats).forEach((k) => ((stats as Record<string, number>)[k] = 0));
  });
  const { app, faults, random } = sim;

  app.post('/messages', (req, res) => {
    const { clientMessageId, to, ref, receiptUrl } = req.body as Record<string, string>;
    if (faults.outage) {
      stats.rejectedOutage += 1;
      res.status(503).json({ error: 'vendor outage' });
      return;
    }
    const existing = byClientId.get(clientMessageId);
    if (existing) {
      // Same client message ID: the vendor does not send it again.
      stats.duplicateRequests += 1;
      res.json({ vendorMessageId: existing.vendorMessageId, duplicate: true });
      return;
    }
    if (!takeToken(faults.ratePerSec)) {
      stats.rejectedRate += 1;
      res.status(429).setHeader('retry-after', '1');
      res.json({ error: 'rate limited' });
      return;
    }
    const sent: Sent = { vendorMessageId: `${channel}_${randomUUID()}`, to, ref, dropped: random() < faults.dropRate };
    byClientId.set(clientMessageId, sent);
    stats.accepted += 1;
    stats.costPaise += faults.costPaise;
    if (sent.dropped) {
      stats.dropped += 1; // accepted, never delivered, no receipt: "drops without telling us"
    } else {
      const perRef = deliveries.get(ref) ?? new Map<string, number>();
      perRef.set(to, (perRef.get(to) ?? 0) + 1);
      deliveries.set(ref, perRef);
      setTimeout(() => {
        stats.receiptsSent += 1;
        void fetch(receiptUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ vendorMessageId: sent.vendorMessageId, clientMessageId, status: 'DELIVERED' }),
        }).catch(() => undefined);
      }, faults.receiptDelayMs).unref();
    }
    res.json({ vendorMessageId: sent.vendorMessageId });
  });

  app.get('/ledger', (_req, res) => {
    res.json({ channel, ...stats, refs: [...deliveries.keys()] });
  });

  /** Phones that really received a message for `ref`, and any that received it twice. */
  app.get('/deliveries/:ref', (req, res) => {
    const perRef = deliveries.get(req.params.ref) ?? new Map<string, number>();
    res.json({
      ref: req.params.ref,
      phones: [...perRef.keys()],
      duplicates: [...perRef.entries()].filter(([, n]) => n > 1).map(([phone]) => phone),
    });
  });

  finish(app);
  await listen(app, Number(process.env.PORT ?? (channel === 'sms' ? 4002 : 4003)));
}

void main();
