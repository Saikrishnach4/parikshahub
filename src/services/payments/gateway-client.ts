// Talks to the payment gateway (the simulator locally). Every call that can
// create money movement carries our idempotency key.
import { env } from '../../lib/config';
import { httpJson } from '../../lib/http';

export type GatewayStatus = 'CREATED' | 'CAPTURED' | 'FAILED' | 'CANCELLED' | 'NOT_FOUND';

const base = () => env('GATEWAY_URL', 'http://localhost:4001');

export async function createPayment(merchantRef: string, amountPaise: number, callbackUrl: string) {
  const res = await httpJson<{ paymentId: string; checkoutUrl: string; status: GatewayStatus }>(`${base()}/payments`, {
    method: 'POST',
    body: { merchantRef, amountPaise, callbackUrl },
    timeoutMs: 3000,
  });
  if (res.status >= 300) throw new Error(`gateway create failed with ${res.status}`);
  return res.body;
}

/** The status query is the source of truth for money (decision D2). */
export async function queryStatus(merchantRef: string): Promise<{ status: GatewayStatus; paymentId?: string; checkoutUrl?: string }> {
  const res = await httpJson<{ status: GatewayStatus; paymentId?: string; checkoutUrl?: string }>(
    `${base()}/payments/by-ref/${encodeURIComponent(merchantRef)}`,
    { timeoutMs: 3000 },
  );
  if (res.status === 404) return { status: 'NOT_FOUND' };
  if (res.status >= 300) throw new Error(`gateway status failed with ${res.status}`);
  return res.body;
}

export async function cancelPayment(paymentId: string): Promise<void> {
  await httpJson(`${base()}/payments/${paymentId}/cancel`, { method: 'POST', timeoutMs: 3000 });
}

export async function refund(idempotencyKey: string, paymentId: string, amountPaise: number) {
  const res = await httpJson<{ refundId: string; status: string }>(`${base()}/refunds`, {
    method: 'POST',
    body: { idempotencyKey, paymentId, amountPaise },
    timeoutMs: 3000,
  });
  if (res.status >= 300) throw new Error(`gateway refund failed with ${res.status}`);
  return res.body;
}
