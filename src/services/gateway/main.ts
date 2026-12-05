// Gateway: the only public entry point. It serves the web UI, checks login
// tokens, and forwards /api/<service>/... to the right service with the
// caller's identity and a trace ID.
import http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { advanceSharedTime, CLOCK_OFFSET_KEY, setSharedTime, SharedClock } from '../../lib/clock';
import { env } from '../../lib/config';
import { HttpError } from '../../lib/errors';
import { CALLER_HEADER, createApp, finish, httpJson, listen, type Caller } from '../../lib/http';
import { log } from '../../lib/logger';
import { createRedis } from '../../lib/redis';
import { currentTraceId, TRACE_HEADER } from '../../lib/trace';

const upstreams: Record<string, string> = {
  registration: env('REGISTRATION_URL', 'http://localhost:3001'),
  payments: env('PAYMENTS_URL', 'http://localhost:3002'),
  exam: env('EXAM_URL', 'http://localhost:3003'),
  scanning: env('SCANNING_URL', 'http://localhost:3004'),
  scoring: env('SCORING_URL', 'http://localhost:3005'),
  lookup: env('LOOKUP_URL', 'http://localhost:3006'),
  notifications: env('NOTIFICATIONS_URL', 'http://localhost:3007'),
};

/** Internal-only paths that must never be reachable from outside. */
const blocked = [/^\/payments\/gateway\//, /^\/notifications\/receipts\//];

const secret = () => env('JWT_SECRET', 'local-demo-jwt-secret');
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

function callerFrom(req: Request): Caller | undefined {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) return undefined;
  try {
    return jwt.verify(header.slice(7), secret()) as Caller;
  } catch {
    throw new HttpError(401, 'Login expired or invalid; please log in again', 'bad_token');
  }
}

/** Streams the request to the upstream service and the answer back. */
function forward(req: Request, res: Response, base: string, upstreamPath: string, who: Caller | undefined): void {
  const target = new URL(upstreamPath, base);
  const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host, [TRACE_HEADER]: currentTraceId() };
  delete headers[CALLER_HEADER]; // never trust an identity sent by the client
  delete headers.authorization;
  if (who) headers[CALLER_HEADER] = JSON.stringify(who);
  // express.json() already read JSON bodies, so send the parsed body again; stream anything else (sheet images).
  const json = req.is('application/json') ? Buffer.from(JSON.stringify(req.body ?? {})) : undefined;
  if (json) headers['content-length'] = String(json.length);
  const upstream = http.request(target, { method: req.method, headers, agent }, (answer) => {
    res.status(answer.statusCode ?? 502);
    for (const [k, v] of Object.entries(answer.headers)) if (v !== undefined && k !== 'connection') res.setHeader(k, v);
    answer.pipe(res);
  });
  upstream.on('error', (err) => {
    log.warn({ err: String(err), target: target.href }, 'upstream unavailable');
    if (!res.headersSent) res.status(503).json({ error: 'unavailable', message: 'That part of the system is temporarily unavailable', traceId: currentTraceId() });
  });
  if (json) upstream.end(json);
  else req.pipe(upstream);
}

async function main() {
  const redis = createRedis();
  const clock = new SharedClock(redis);
  await clock.start();
  const app = createApp();

  app.post('/api/auth/login', async (req, res) => {
    const answer = await httpJson<Caller & { message?: string }>(`${upstreams.registration}/auth/login`, { method: 'POST', body: req.body });
    if (answer.status !== 200) {
      res.status(answer.status).json(answer.body);
      return;
    }
    const token = jwt.sign(answer.body, secret(), { expiresIn: '12h' });
    res.json({ token, caller: answer.body });
  });

  /** The shared clock. The scenario runner uses this to reach the publication minute. */
  app.get('/api/admin/clock', async (_req, res) => {
    res.json({ now: clock.now().toISOString(), offsetMs: Number((await redis.get(CLOCK_OFFSET_KEY)) ?? 0) });
  });
  app.post('/api/admin/clock', async (req, res) => {
    const who = callerFrom(req);
    if (who?.role !== 'controller') throw new HttpError(403, 'Only the controller can move the clock', 'forbidden');
    if (env('ALLOW_CLOCK_CONTROL', 'false') !== 'true') throw new HttpError(403, 'Clock control is disabled', 'forbidden');
    if (req.body.reset) await redis.del(CLOCK_OFFSET_KEY);
    else if (req.body.advanceMs) await advanceSharedTime(redis, Number(req.body.advanceMs));
    else if (req.body.setTo) await setSharedTime(redis, new Date(req.body.setTo));
    await clock.refresh();
    res.json({ now: clock.now().toISOString() });
  });

  // /api/<service>/<path> -> http://<service>/<path>
  app.use('/api/:service', (req: Request, res: Response) => {
    const service = String(req.params.service);
    const base = upstreams[service];
    if (!base) throw new HttpError(404, `No service ${service}`, 'not_found');
    const rest = req.originalUrl.slice(`/api/${service}`.length) || '/';
    if (blocked.some((rx) => rx.test(`/${service}${rest}`))) throw new HttpError(404, 'Not found', 'not_found');
    forward(req, res, base, rest, callerFrom(req));
  });

  // The web UI (built by Vite). Unknown paths fall back to index.html for client-side routing.
  const webRoot = path.join(__dirname, '..', '..', '..', 'web', 'dist');
  app.use(express.static(webRoot));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));

  finish(app);
  await listen(app, Number(process.env.PORT ?? 8080));
}

void main();
