// Express setup shared by every service: JSON, trace IDs, the caller's identity,
// health checks and one error handler.
import express, { type NextFunction, type Request, type Response } from 'express';
import { HttpError } from './errors';
import { log } from './logger';
import { currentTraceId, TRACE_HEADER, withTrace } from './trace';

export type Role = 'candidate' | 'controller' | 'expert' | 'reviewer' | 'helpdesk' | 'department' | 'hub';

export interface Caller {
  userId: string;
  role: Role;
  applicantId?: string;
  rollNo?: string;
  departmentCode?: string;
  hubCode?: string;
}

/** The gateway verifies the login token and passes the caller in this header. */
export const CALLER_HEADER = 'x-ph-caller';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const incoming = req.header(TRACE_HEADER);
    withTrace(incoming, () => {
      res.setHeader(TRACE_HEADER, currentTraceId());
      const started = Date.now();
      const traceId = currentTraceId(); // 'finish' fires outside this async context, so keep the ID
      if (req.path !== '/health') {
        res.on('finish', () => log.info({ traceId, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started }, 'request'));
      }
      next();
    });
  });
  app.use(express.json({ limit: '5mb' }));
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: process.env.SERVICE_NAME });
  });
  return app;
}

export function caller(req: Request): Caller | undefined {
  const raw = req.header(CALLER_HEADER);
  if (!raw) return undefined;
  return JSON.parse(raw) as Caller;
}

export function requireRole(req: Request, ...roles: Role[]): Caller {
  const who = caller(req);
  if (!who) throw new HttpError(401, 'Login required', 'unauthenticated');
  if (!roles.includes(who.role)) throw new HttpError(403, `Needs role ${roles.join(' or ')}`, 'forbidden');
  return who;
}

/** A candidate may only act on their own record; staff roles listed in `staff` may act on anyone's. */
export function requireSelfOrStaff(req: Request, applicantId: string, ...staff: Role[]): Caller {
  const who = requireRole(req, 'candidate', ...staff);
  if (who.role === 'candidate' && who.applicantId !== applicantId) {
    throw new HttpError(403, 'You can only see your own record', 'forbidden');
  }
  return who;
}

export function finish(app: express.Express): void {
  app.use((req: Request, _res: Response, next: NextFunction) => next(new HttpError(404, `No route ${req.method} ${req.path}`, 'not_found')));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message, traceId: currentTraceId() });
      return;
    }
    const status = (err as { status?: number }).status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: 'bad_request', message: String((err as Error).message), traceId: currentTraceId() });
      return;
    }
    log.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal', message: 'Something went wrong', traceId: currentTraceId() });
  });
}

export function listen(app: express.Express, port: number): Promise<void> {
  return new Promise((resolve) => {
    app.listen(port, () => {
      log.info({ port }, 'listening');
      resolve();
    });
  });
}

/** Calls another service or a simulator over HTTP, passing the trace ID along. */
export async function httpJson<T>(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', [TRACE_HEADER]: currentTraceId(), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 5000),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}
