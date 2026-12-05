// HMAC-SHA256 signatures for webhooks we send (departments) and receive (gateway).
// The signed string is "<timestamp>.<raw body>" so a captured request cannot be
// replayed later with a new timestamp.
import { createHmac, timingSafeEqual } from 'node:crypto';

export function sign(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function verify(secret: string, timestamp: string, body: string, signature: string): boolean {
  const expected = Buffer.from(sign(secret, timestamp, body), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Replay protection: a signed timestamp more than `toleranceSec` away from now is refused. */
export function isFresh(timestamp: string, now: Date, toleranceSec = 300): boolean {
  const seconds = Number(timestamp);
  return Number.isFinite(seconds) && Math.abs(now.getTime() / 1000 - seconds) <= toleranceSec;
}
