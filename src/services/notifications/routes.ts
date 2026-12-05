import { desc, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { config } from '../../lib/config';
import { resetTables } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { requireRole, requireSelfOrStaff } from '../../lib/http';
import { AllQueues } from '../../contracts/topology';
import type { Runtime } from '../../lib/runtime';
import { markDelivered } from './messages';
import { alerts, departments, notifications } from './schema';

export function registerRoutes(app: Express, rt: Runtime): void {
  /** Vendor delivery receipts (internal network; vendors do not go through the gateway). */
  app.post('/receipts/:channel', async (req, res) => {
    const body = z.object({ clientMessageId: z.string().uuid(), status: z.string() }).parse(req.body);
    if (body.status === 'DELIVERED') await markDelivered(rt.db, rt.clock, body.clientMessageId);
    res.json({ ok: true });
  });

  app.get('/notifications/:applicantId', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'helpdesk', 'controller');
    res.json(await rt.db.select().from(notifications).where(eq(notifications.applicantId, req.params.applicantId)).orderBy(notifications.notBefore));
  });

  app.post('/departments', async (req, res) => {
    requireRole(req, 'controller');
    const list = z.array(z.object({ code: z.string(), webhookUrl: z.string().url() })).parse(req.body.departments);
    for (const d of list) await rt.db.insert(departments).values(d).onConflictDoUpdate({ target: departments.code, set: { webhookUrl: d.webhookUrl } });
    res.json({ ok: true });
  });

  app.get('/webhooks', async (req, res) => {
    requireRole(req, 'controller');
    res.json(await rows(rt.db, sql`select department_code, revision_no, status, count(*)::int as n, max(attempts) as max_attempts from webhook_deliveries group by 1, 2, 3 order by 1, 2`));
  });

  app.get('/alerts', async (req, res) => {
    requireRole(req, 'controller', 'reviewer', 'helpdesk');
    res.json(await rt.db.select().from(alerts).orderBy(desc(alerts.id)).limit(Number(req.query.limit ?? 50)));
  });

  /** Invariant 9 numbers for one notification ref (for example RESULT:r1). */
  app.get('/admin/check', async (req, res) => {
    requireRole(req, 'controller');
    const ref = String(req.query.ref ?? '');
    const byStatus = await rows(rt.db, sql`select channel, status, count(*)::int as n from notifications where ref = ${ref} group by 1, 2 order by 1, 2`);
    const [reach] = await rows<{ candidates: number; delivered_somewhere: number }>(rt.db, sql`
      select count(distinct applicant_id)::int as candidates,
             count(distinct applicant_id) filter (where status = 'DELIVERED')::int as delivered_somewhere
      from notifications where ref = ${ref}`);
    res.json({ ref, byStatus, ...reach });
  });

  /** Depth of every queue, its DLQ and its parked queue (for the operator). */
  app.get('/admin/queues', async (req, res) => {
    requireRole(req, 'controller');
    const out = [];
    for (const q of AllQueues) {
      out.push({ queue: q, ready: await rt.broker.depth(q), dlq: await rt.broker.depth(`${q}.dlq`), parked: await rt.broker.depth(`${q}.parked`) });
    }
    res.json(out);
  });

  /** Moves messages from Q.dlq (or Q.parked) back to Q once the cause is fixed. */
  app.post('/admin/queues/:queue/replay', async (req, res) => {
    requireRole(req, 'controller');
    const queue = String(req.params.queue);
    if (!AllQueues.includes(queue)) throw new HttpError(404, `No queue ${queue}`, 'not_found');
    const body = z.object({ from: z.enum(['dlq', 'parked']).default('dlq'), max: z.number().int().min(1).max(100000).default(1000) }).parse(req.body ?? {});
    const moved = await rt.broker.replay(queue, body.from, body.max);
    res.json({ queue, from: body.from, moved });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await resetTables(rt, ['contacts', 'notifications', 'departments', 'webhook_deliveries', 'alerts', 'known_revisions']);
    res.json({ ok: true });
  });

}
