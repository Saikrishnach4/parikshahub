// Payment gateway simulator. Confirms payments by callback AND by status query,
// and can be told to misbehave the way the real one does.
import { randomUUID } from 'node:crypto';
import { env } from '../lib/config';
import { sign } from '../lib/hmac';
import { finish, listen } from '../lib/http';
import { log } from '../lib/logger';
import { createSimulator, sleep } from './common';

interface Payment {
  paymentId: string;
  merchantRef: string;
  amountPaise: number;
  callbackUrl: string;
  status: 'CREATED' | 'CAPTURED' | 'FAILED' | 'CANCELLED';
  capturedAt?: number;
}

interface Refund {
  refundId: string;
  idempotencyKey: string;
  paymentId: string;
  amountPaise: number;
}

const defaults = {
  /** Share of create calls that hang past the client's timeout (the payment IS created). */
  createTimeoutRate: 0,
  createDelayMs: 6000,
  /** Extra identical callbacks sent straight away. */
  duplicateCallbacks: 0,
  /** If > 0, one more callback is sent this long after capture (shared-clock time). */
  lateCallbackDelayMs: 0,
  /** Share of payments whose immediate callback is never sent. */
  dropCallbackRate: 0,
  /** For this long after capture the status query still says CREATED (they disagree). */
  statusLagMs: 0,
  /** Share of refund calls that hang past the client's timeout (the refund IS made). */
  refundTimeoutRate: 0,
};

const payments = new Map<string, Payment>();
const byRef = new Map<string, string>();
const refunds = new Map<string, Refund>();
let delayed: Array<{ dueAt: number; payment: Payment }> = [];
let callbacksSent = 0;

async function main() {
  const secret = env('GATEWAY_WEBHOOK_SECRET', 'local-gateway-secret');
  const publicUrl = env('GATEWAY_PUBLIC_URL', 'http://localhost:4001');
  const sim = await createSimulator(defaults, () => {
    payments.clear();
    byRef.clear();
    refunds.clear();
    delayed = [];
    callbacksSent = 0;
  });
  const { app, faults, clock, random } = sim;

  async function sendCallback(p: Payment) {
    const body = JSON.stringify({ merchantRef: p.merchantRef, paymentId: p.paymentId, status: p.status });
    const timestamp = String(clock.now().getTime());
    callbacksSent += 1;
    try {
      await fetch(p.callbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-timestamp': timestamp, 'x-gateway-signature': sign(secret, timestamp, body) },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      log.warn({ err: String(err), paymentId: p.paymentId }, 'callback delivery failed');
    }
  }

  // Fire late callbacks once the shared clock passes their due time.
  setInterval(() => {
    const now = clock.now().getTime();
    const due = delayed.filter((d) => d.dueAt <= now);
    delayed = delayed.filter((d) => d.dueAt > now);
    for (const d of due) void sendCallback(d.payment);
  }, 200).unref();

  app.post('/payments', async (req, res) => {
    const { merchantRef, amountPaise, callbackUrl } = req.body;
    let payment = payments.get(byRef.get(merchantRef) ?? '');
    if (!payment) {
      payment = { paymentId: `pay_${randomUUID()}`, merchantRef, amountPaise, callbackUrl, status: 'CREATED' };
      payments.set(payment.paymentId, payment);
      byRef.set(merchantRef, payment.paymentId);
    }
    if (random() < faults.createTimeoutRate) await sleep(faults.createDelayMs);
    res.json({ paymentId: payment.paymentId, checkoutUrl: `${publicUrl}/checkout/${payment.paymentId}`, status: payment.status });
  });

  app.get('/payments/by-ref/:ref', (req, res) => {
    const p = payments.get(byRef.get(req.params.ref) ?? '');
    if (!p) {
      res.status(404).json({ status: 'NOT_FOUND' });
      return;
    }
    const lagging = p.status === 'CAPTURED' && clock.now().getTime() - (p.capturedAt ?? 0) < faults.statusLagMs;
    res.json({ paymentId: p.paymentId, status: lagging ? 'CREATED' : p.status, checkoutUrl: `${publicUrl}/checkout/${p.paymentId}` });
  });

  /** A tiny checkout page so a human can pay from the UI. */
  app.get('/checkout/:id', (req, res) => {
    const p = payments.get(req.params.id);
    if (!p) {
      res.status(404).send('Unknown payment');
      return;
    }
    res.send(`<html><body style="font-family:sans-serif"><h2>Simulated gateway</h2>
      <p>Pay ₹${p.amountPaise / 100} (ref ${p.merchantRef})</p><p>Status: ${p.status}</p>
      <form method="post" action="/payments/${p.paymentId}/complete?outcome=success&html=1"><button>Pay</button></form>
      <form method="post" action="/payments/${p.paymentId}/complete?outcome=failure&html=1"><button>Fail</button></form></body></html>`);
  });

  /** The customer finishing (or failing) checkout. */
  app.post('/payments/:id/complete', async (req, res) => {
    const p = payments.get(req.params.id);
    if (!p) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const outcome = (req.query.outcome as string) ?? req.body?.outcome ?? 'success';
    if (p.status === 'CREATED') {
      p.status = outcome === 'success' ? 'CAPTURED' : 'FAILED';
      if (p.status === 'CAPTURED') p.capturedAt = clock.now().getTime();
      if (random() >= faults.dropCallbackRate) void sendCallback(p);
      for (let i = 0; i < faults.duplicateCallbacks; i++) void sendCallback(p);
      if (faults.lateCallbackDelayMs > 0) delayed.push({ dueAt: clock.now().getTime() + faults.lateCallbackDelayMs, payment: p });
    }
    if (req.query.html) res.send(`<p>Payment ${p.status}. You can close this tab.</p>`);
    else res.json({ paymentId: p.paymentId, status: p.status });
  });

  app.post('/payments/:id/cancel', (req, res) => {
    const p = payments.get(req.params.id);
    if (p && p.status === 'CREATED') p.status = 'CANCELLED';
    res.json({ status: p?.status ?? 'NOT_FOUND' });
  });

  app.post('/refunds', async (req, res) => {
    const { idempotencyKey, paymentId, amountPaise } = req.body;
    let refund = refunds.get(idempotencyKey);
    if (!refund) {
      const p = payments.get(paymentId);
      if (!p || p.status !== 'CAPTURED') {
        res.status(409).json({ error: 'payment not captured' });
        return;
      }
      refund = { refundId: `rf_${randomUUID()}`, idempotencyKey, paymentId, amountPaise };
      refunds.set(idempotencyKey, refund);
    }
    if (random() < faults.refundTimeoutRate) await sleep(faults.createDelayMs);
    res.json({ refundId: refund.refundId, status: 'COMPLETED' });
  });

  /** Everything the gateway did, for the scenario runner's money checks. */
  app.get('/ledger', (_req, res) => {
    res.json({ payments: [...payments.values()], refunds: [...refunds.values()], callbacksSent, delayedPending: delayed.length });
  });

  finish(app);
  await listen(app, Number(process.env.PORT ?? 4001));
}

void main();
