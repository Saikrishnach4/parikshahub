// JSON logs. Every line carries the service name and the current trace ID,
// so `docker compose logs | grep <traceId>` shows one request across services.
import pino from 'pino';
import { currentTraceId } from './trace';

const base = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: process.env.SERVICE_NAME ?? 'unknown' },
  mixin: () => ({ traceId: currentTraceId() }),
});

export const log = base;
