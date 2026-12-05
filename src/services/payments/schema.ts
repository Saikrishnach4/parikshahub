// Payments owns fee orders, gateway attempts, callbacks and refunds.
import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, processedMessages } from '../../lib/db';

/** Who may pay, and who is waived. Built from applicant.registered. */
export const payers = pgTable('payers', {
  applicantId: text('applicant_id').primaryKey(),
  feeWaiver: boolean('fee_waiver').notNull(),
});

/**
 * One order per thing being paid for: (EXAM_FEE, applicantId) or (OBJECTION, objectionId).
 * The unique index is what makes "pay the exam fee once" a database rule.
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: text('purpose').$type<'EXAM_FEE' | 'OBJECTION'>().notNull(),
    reference: text('reference').notNull(),
    applicantId: text('applicant_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').$type<'OPEN' | 'PAID' | 'WAIVED'>().notNull().default('OPEN'),
    paidAttemptId: uuid('paid_attempt_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('orders_purpose_reference_uq').on(t.purpose, t.reference)],
);

/**
 * One try at the gateway. Its ID is our merchant reference and the gateway's
 * idempotency key, so retrying a create never creates a second charge.
 * At most one attempt per order may be open at a time.
 */
export const attempts = pgTable(
  'attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull(),
    status: text('status').$type<'INITIATED' | 'PENDING' | 'CAPTURED' | 'FAILED'>().notNull(),
    gatewayPaymentId: text('gateway_payment_id'),
    checkoutUrl: text('checkout_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull(),
    checks: integer('checks').notNull().default(0),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('attempts_one_open_per_order_uq').on(t.orderId).where(sql`status in ('INITIATED', 'PENDING')`),
    index('attempts_next_check_idx').on(t.nextCheckAt).where(sql`status in ('INITIATED', 'PENDING')`),
  ],
);

/** Every callback we received, kept for audit, even duplicates. */
export const callbacks = pgTable('callbacks', {
  id: uuid('id').primaryKey().defaultRandom(),
  attemptId: text('attempt_id').notNull(),
  claimedStatus: text('claimed_status').notNull(),
  signatureOk: boolean('signature_ok').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  body: jsonb('body').notNull(),
});

/** At most one refund per captured attempt: that is "refunded exactly once". */
export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    reason: text('reason').$type<'OBJECTION_UPHELD' | 'DUPLICATE_CAPTURE'>().notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').$type<'PENDING' | 'COMPLETED'>().notNull().default('PENDING'),
    gatewayRefundId: text('gateway_refund_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('refunds_attempt_uq').on(t.attemptId)],
);
