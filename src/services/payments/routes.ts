import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { resetTables } from '../../lib/consumers';
import { config, env } from '../../lib/config';
import { HttpError } from '../../lib/errors';
import { verify } from '../../lib/hmac';
import { requireRole, requireSelfOrStaff } from '../../lib/http';
import { Queues } from '../../contracts/topology';
import type { Runtime } from '../../lib/runtime';
import * as gateway from './gateway-client';
import { applyGatewayStatus, ensureExamFeeOrder, startPayment } from './ledger';
import { attempts, callbacks, orders, refunds } from './schema';

export function registerRoutes(app: Express, rt: Runtime): void {
  const callbackUrl = env('PAYMENTS_CALLBACK_URL', 'http://payments:3002/gateway/callback');

  /** Pay (or get the waiver for) the exam fee. Calling it again never starts a second charge. */
  app.post('/exam-fee/:applicantId/pay', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'controller');
    const order = await ensureExamFeeOrder(rt.db, rt.clock, req.params.applicantId);
    res.json(await startPayment(rt.db, rt.clock, order, callbackUrl));
  });

  app.get('/exam-fee/:applicantId', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'controller', 'helpdesk');
    const [order] = await rt.db
      .select()
      .from(orders)
      .where(and(eq(orders.purpose, 'EXAM_FEE'), eq(orders.reference, req.params.applicantId)));
    if (!order) {
      res.json({ status: 'NOT_STARTED' });
      return;
    }
    const tries = await rt.db.select().from(attempts).where(eq(attempts.orderId, order.id));
    res.json({ order, attempts: tries });
  });

  app.post('/objections/:objectionId/pay', async (req, res) => {
    const who = requireRole(req, 'candidate');
    const [order] = await rt.db
      .select()
      .from(orders)
      .where(and(eq(orders.purpose, 'OBJECTION'), eq(orders.reference, req.params.objectionId)));
    if (!order) throw new HttpError(404, 'Objection not known to payments yet; try again shortly', 'not_found');
    if (order.applicantId !== who.applicantId) throw new HttpError(403, 'Not your objection', 'forbidden');
    res.json(await startPayment(rt.db, rt.clock, order, callbackUrl));
  });

  app.get('/objections/:objectionId', async (req, res) => {
    const who = requireRole(req, 'candidate', 'expert', 'controller');
    const [order] = await rt.db
      .select()
      .from(orders)
      .where(and(eq(orders.purpose, 'OBJECTION'), eq(orders.reference, req.params.objectionId)));
    if (order && who.role === 'candidate' && order.applicantId !== who.applicantId) throw new HttpError(403, 'Not your objection', 'forbidden');
    const refund = order ? await rt.db.select().from(refunds).where(eq(refunds.orderId, order.id)) : [];
    res.json({ order: order ?? null, refunds: refund });
  });

  /**
   * Gateway callback. We record it, check the signature, then ask the gateway
   * for the real status: a callback is a hint, the status query decides.
   */
  app.post('/gateway/callback', async (req, res) => {
    const timestamp = req.header('x-gateway-timestamp') ?? '';
    const signature = req.header('x-gateway-signature') ?? '';
    const signatureOk = verify(env('GATEWAY_WEBHOOK_SECRET', 'local-gateway-secret'), timestamp, JSON.stringify(req.body), signature);
    const body = z.object({ merchantRef: z.string(), status: z.string(), paymentId: z.string() }).parse(req.body);
    await rt.db.insert(callbacks).values({
      attemptId: body.merchantRef,
      claimedStatus: body.status,
      signatureOk,
      receivedAt: rt.clock.now(),
      body: req.body,
    });
    if (!signatureOk) throw new HttpError(401, 'Bad signature', 'bad_signature');
    try {
      await applyGatewayStatus(rt.db, rt.clock, body.merchantRef, await gateway.queryStatus(body.merchantRef));
    } catch {
      // Gateway status query is down: the reconciler will retry. Still answer 200 so the gateway stops resending.
    }
    res.json({ ok: true });
  });

  /** Money summary used by the scenario runner and the controller dashboard. */
  app.get('/admin/summary', async (req, res) => {
    requireRole(req, 'controller');
    const result = await rt.db.execute(sql`
      select
        (select count(*) from orders where purpose = 'EXAM_FEE' and status = 'PAID')::int as fees_paid,
        (select count(*) from orders where purpose = 'EXAM_FEE' and status = 'WAIVED')::int as fees_waived,
        (select count(*) from attempts where status = 'CAPTURED')::int as captured_attempts,
        (select count(*) from attempts where status in ('INITIATED', 'PENDING'))::int as open_attempts,
        (select count(*) from refunds)::int as refunds,
        (select count(*) from refunds where status = 'COMPLETED')::int as refunds_completed,
        (select count(*) from callbacks)::int as callbacks_received`);
    res.json(result.rows[0]);
  });

  /** Which order each attempt belongs to, so the runner can match the gateway's own ledger. */
  app.get('/admin/attempts', async (req, res) => {
    requireRole(req, 'controller');
    const result = await rt.db.execute(sql`
      select a.id as attempt_id, o.purpose, o.reference, o.applicant_id, o.amount_paise, o.status as order_status
      from attempts a join orders o on o.id = a.order_id`);
    const waived = await rt.db.execute(sql`select reference, applicant_id from orders where status = 'WAIVED'`);
    res.json({ attempts: result.rows, waived: waived.rows });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await resetTables(rt, ['payers', 'orders', 'attempts', 'callbacks', 'refunds']);
    res.json({ ok: true });
  });

}
