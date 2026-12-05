// The rules that keep money correct. Every change happens in one transaction
// with the order row locked, and announces itself through the outbox.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Events } from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import type { Db, Tx } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { log } from '../../lib/logger';
import { enqueueJobs, publishEvent } from '../../lib/outbox';
import * as gateway from './gateway-client';
import { attempts, orders, payers, refunds } from './schema';

export const EXAM_FEE_PAISE = 500_00;
export const OBJECTION_FEE_PAISE = 100_00;
/** An unpaid checkout is cancelled after this long, which allows a fresh attempt. */
export const ATTEMPT_EXPIRY_MS = 30 * 60_000;

type Order = typeof orders.$inferSelect;
type Attempt = typeof attempts.$inferSelect;

export interface PayResponse {
  orderId: string;
  status: string;
  attemptId?: string;
  checkoutUrl?: string | null;
  message: string;
}

/** Finds or creates the single order for this purpose, locked for update. */
async function lockOrder(tx: Tx, purpose: Order['purpose'], reference: string): Promise<Order | undefined> {
  const [order] = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.purpose, purpose), eq(orders.reference, reference)))
    .for('update');
  return order;
}

export async function ensureExamFeeOrder(db: Db, clock: Clock, applicantId: string): Promise<Order> {
  return db.transaction(async (tx) => {
    const [payer] = await tx.select().from(payers).where(eq(payers.applicantId, applicantId));
    if (!payer) throw new HttpError(404, 'Applicant not known to payments yet; try again shortly', 'not_found');
    await tx
      .insert(orders)
      .values({ purpose: 'EXAM_FEE', reference: applicantId, applicantId, amountPaise: EXAM_FEE_PAISE, createdAt: clock.now() })
      .onConflictDoNothing();
    const order = (await lockOrder(tx, 'EXAM_FEE', applicantId))!;
    if (payer.feeWaiver && order.status === 'OPEN') {
      const [waived] = await tx
        .update(orders)
        .set({ status: 'WAIVED', amountPaise: 0, paidAt: clock.now() })
        .where(eq(orders.id, order.id))
        .returning();
      await publishEvent(tx, {
        type: Events.FeeSettled,
        payload: { applicantId, orderId: order.id, mode: 'WAIVED', amountPaise: 0 },
      });
      return waived;
    }
    return order;
  });
}

/**
 * Starts (or resumes) paying an order. If an attempt is already open we return
 * it instead of creating another: the applicant cannot start a second charge
 * while the first is still unresolved.
 */
export async function startPayment(db: Db, clock: Clock, order: Order, callbackUrl: string): Promise<PayResponse> {
  if (order.status !== 'OPEN') {
    return { orderId: order.id, status: order.status, message: 'Already settled' };
  }
  const attempt = await db.transaction(async (tx) => {
    await lockOrder(tx, order.purpose, order.reference);
    const [open] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.orderId, order.id), inArray(attempts.status, ['INITIATED', 'PENDING'])));
    if (open) return open;
    const [created] = await tx
      .insert(attempts)
      .values({ orderId: order.id, status: 'INITIATED', createdAt: clock.now(), nextCheckAt: new Date(clock.now().getTime() + 10_000) })
      .returning();
    return created;
  });

  if (attempt.status === 'PENDING') {
    return { orderId: order.id, status: 'PENDING', attemptId: attempt.id, checkoutUrl: attempt.checkoutUrl, message: 'Resume your payment' };
  }

  try {
    const created = await gateway.createPayment(attempt.id, order.amountPaise, callbackUrl);
    await db
      .update(attempts)
      .set({ status: 'PENDING', gatewayPaymentId: created.paymentId, checkoutUrl: created.checkoutUrl })
      .where(and(eq(attempts.id, attempt.id), eq(attempts.status, 'INITIATED')));
    return { orderId: order.id, status: 'PENDING', attemptId: attempt.id, checkoutUrl: created.checkoutUrl, message: 'Complete payment at the gateway' };
  } catch (err) {
    // Timeout or error: we do not know whether the gateway created it. The attempt
    // stays INITIATED and the reconciler asks the gateway by our reference.
    log.warn({ err: String(err), attemptId: attempt.id }, 'gateway create did not answer; reconciler will check');
    return { orderId: order.id, status: 'CHECKING', attemptId: attempt.id, message: 'Gateway is slow; we are checking. Do not pay again.' };
  }
}

/**
 * Applies what the gateway's status query said about an attempt.
 * Safe to call any number of times, in any order, from callbacks or the reconciler.
 */
export async function applyGatewayStatus(
  db: Db,
  clock: Clock,
  attemptId: string,
  result: { status: gateway.GatewayStatus; paymentId?: string; checkoutUrl?: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [attempt] = await tx.select().from(attempts).where(eq(attempts.id, attemptId));
    if (!attempt) return;
    const [order] = await tx.select().from(orders).where(eq(orders.id, attempt.orderId)).for('update');
    const [current] = await tx.select().from(attempts).where(eq(attempts.id, attemptId)).for('update');
    if (current.status === 'CAPTURED' || current.status === 'FAILED') {
      // Already final. A capture arriving for a FAILED attempt is handled below.
      if (!(current.status === 'FAILED' && result.status === 'CAPTURED')) return;
    }

    if (result.status === 'CAPTURED') {
      await tx
        .update(attempts)
        .set({ status: 'CAPTURED', capturedAt: clock.now(), gatewayPaymentId: result.paymentId ?? current.gatewayPaymentId })
        .where(eq(attempts.id, attemptId));
      if (order.status === 'OPEN') {
        await tx.update(orders).set({ status: 'PAID', paidAttemptId: attemptId, paidAt: clock.now() }).where(eq(orders.id, order.id));
        await announcePaid(tx, order);
      } else {
        // The order was already settled by another attempt: give this money back.
        await createRefund(tx, clock, order, current, 'DUPLICATE_CAPTURE');
      }
      return;
    }

    if (result.status === 'FAILED' || result.status === 'CANCELLED' || (result.status === 'NOT_FOUND' && current.status === 'INITIATED')) {
      await tx.update(attempts).set({ status: 'FAILED' }).where(eq(attempts.id, attemptId));
      return;
    }

    // Still CREATED at the gateway: check again later, with back-off.
    const checks = current.checks + 1;
    const delay = Math.min(10_000 * 2 ** Math.min(checks, 6), 10 * 60_000);
    // If our create call timed out but the gateway did create it, the applicant can now resume it.
    const resumable = current.status === 'INITIATED' && result.status === 'CREATED' && result.paymentId;
    await tx
      .update(attempts)
      .set({
        checks,
        nextCheckAt: new Date(clock.now().getTime() + delay),
        ...(resumable ? { status: 'PENDING' as const, gatewayPaymentId: result.paymentId, checkoutUrl: result.checkoutUrl } : {}),
      })
      .where(eq(attempts.id, attemptId));
  });
}

async function announcePaid(tx: Tx, order: Order): Promise<void> {
  if (order.purpose === 'EXAM_FEE') {
    await publishEvent(tx, {
      type: Events.FeeSettled,
      payload: { applicantId: order.applicantId, orderId: order.id, mode: 'PAID', amountPaise: order.amountPaise },
    });
  } else {
    await publishEvent(tx, { type: Events.ObjectionPaid, payload: { objectionId: order.reference, orderId: order.id } });
  }
}

/** Creates the refund row (unique per attempt) and queues the gateway call. */
export async function createRefund(tx: Tx, clock: Clock, order: Order, attempt: Attempt, reason: 'OBJECTION_UPHELD' | 'DUPLICATE_CAPTURE') {
  const inserted = await tx
    .insert(refunds)
    .values({ orderId: order.id, attemptId: attempt.id, reason, amountPaise: order.amountPaise, createdAt: clock.now() })
    .onConflictDoNothing()
    .returning();
  if (inserted.length === 0) return; // already refunding this attempt
  await enqueueJobs(tx, [{ queue: Queues.refunds, type: 'refund.execute', payload: { refundId: inserted[0].id }, priority: 5 }]);
}

/** Upheld objection: refund the attempt that paid for it, exactly once. */
export async function refundObjection(tx: Tx, clock: Clock, objectionId: string): Promise<void> {
  const order = await lockOrder(tx, 'OBJECTION', objectionId);
  if (!order || order.status !== 'PAID' || !order.paidAttemptId) {
    log.warn({ objectionId }, 'upheld objection has no paid order; nothing to refund');
    return;
  }
  const [attempt] = await tx.select().from(attempts).where(eq(attempts.id, order.paidAttemptId));
  await createRefund(tx, clock, order, attempt, 'OBJECTION_UPHELD');
}

/** Called by the refund worker. Idempotent at the gateway by refund ID. */
export async function executeRefund(db: Db, clock: Clock, refundId: string): Promise<void> {
  const [refund] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  if (!refund || refund.status === 'COMPLETED') return;
  const [attempt] = await db.select().from(attempts).where(eq(attempts.id, refund.attemptId));
  const done = await gateway.refund(refund.id, attempt.gatewayPaymentId!, refund.amountPaise);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(refunds)
      .set({ status: 'COMPLETED', gatewayRefundId: done.refundId, completedAt: clock.now() })
      .where(and(eq(refunds.id, refund.id), eq(refunds.status, 'PENDING')))
      .returning();
    if (updated.length === 0) return;
    const [order] = await tx.select().from(orders).where(eq(orders.id, refund.orderId));
    if (refund.reason === 'OBJECTION_UPHELD') {
      await publishEvent(tx, {
        type: Events.RefundCompleted,
        payload: { objectionId: order.reference, refundId: refund.id, amountPaise: refund.amountPaise },
      });
    }
  });
}

/** Attempts the reconciler should look at now. */
export async function dueAttempts(db: Db, clock: Clock, limit = 100): Promise<Attempt[]> {
  return db
    .select()
    .from(attempts)
    .where(sql`status in ('INITIATED', 'PENDING') and next_check_at <= ${clock.now().toISOString()}`)
    .orderBy(attempts.nextCheckAt)
    .limit(limit);
}

export async function reconcileAttempt(db: Db, clock: Clock, attempt: Attempt): Promise<void> {
  const result = await gateway.queryStatus(attempt.id);
  const age = clock.now().getTime() - attempt.createdAt.getTime();
  if (result.status === 'CREATED' && age > ATTEMPT_EXPIRY_MS && result.paymentId) {
    // Abandoned checkout: cancel at the gateway, then trust what it says next time.
    await gateway.cancelPayment(result.paymentId);
    await applyGatewayStatus(db, clock, attempt.id, await gateway.queryStatus(attempt.id));
    return;
  }
  await applyGatewayStatus(db, clock, attempt.id, result);
}
