// One trace ID follows a request through every service, job and event.
// We keep it in AsyncLocalStorage so code deep inside a handler can read it
// without passing it through every function call.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const TRACE_HEADER = 'x-trace-id';

const storage = new AsyncLocalStorage<{ traceId: string }>();

export function newTraceId(): string {
  return randomUUID();
}

export function currentTraceId(): string {
  return storage.getStore()?.traceId ?? 'no-trace';
}

export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return storage.run({ traceId: traceId || newTraceId() }, fn);
}
