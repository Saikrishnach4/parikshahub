// Every event and every job travels in the same envelope.
import { randomUUID } from 'node:crypto';
import { currentTraceId } from './trace';

export interface Message<P = unknown> {
  messageId: string;
  /** Event type (for example "scan.sheet-read") or job name (for example "admit-card.render"). */
  type: string;
  /** Shape version of the payload. Consumers upcast older versions. */
  version: number;
  occurredAt: string;
  producer: string;
  traceId: string;
  payload: P;
}

export function newMessage<P>(type: string, payload: P, version = 1, occurredAt = new Date()): Message<P> {
  return {
    messageId: randomUUID(),
    type,
    version,
    occurredAt: occurredAt.toISOString(),
    producer: process.env.SERVICE_NAME ?? 'unknown',
    traceId: currentTraceId(),
    payload,
  };
}
