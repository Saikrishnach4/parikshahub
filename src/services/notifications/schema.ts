// Notifications owns contacts, messages to candidates, department webhooks and ops alerts.
import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, processedMessages } from '../../lib/db';

export const contacts = pgTable('contacts', {
  applicantId: text('applicant_id').primaryKey(),
  rollNo: text('roll_no').notNull(),
  phone: text('phone').notNull(),
  whatsappOptIn: boolean('whatsapp_opt_in').notNull(),
});

/**
 * One row per (candidate, message, channel). The unique index is invariant 9:
 * nobody gets the same notification twice on the same channel.
 * The row ID is also the vendor's client message ID, so a retried send is
 * deduplicated by the vendor too.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicantId: text('applicant_id').notNull(),
    ref: text('ref').notNull(),
    channel: text('channel').$type<'SMS' | 'WHATSAPP'>().notNull(),
    text: text('text').notNull(),
    status: text('status').$type<'SCHEDULED' | 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED'>().notNull(),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
    vendorMessageId: text('vendor_message_id'),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    fallbackDone: boolean('fallback_done').notNull().default(false),
  },
  (t) => [
    uniqueIndex('notifications_once_per_channel_uq').on(t.applicantId, t.ref, t.channel),
    index('notifications_due_idx').on(t.notBefore).where(sql`status = 'SCHEDULED'`),
    index('notifications_ref_idx').on(t.ref, t.status),
  ],
);

export const departments = pgTable('departments', {
  code: text('code').primaryKey(),
  webhookUrl: text('webhook_url').notNull(),
});

/** Signed pushes to departments. Retried with back-off for up to 72 hours of (shared) clock time. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceEventId: uuid('source_event_id').notNull(),
    departmentCode: text('department_code').notNull(),
    revisionNo: integer('revision_no').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').$type<'PENDING' | 'DELIVERED' | 'GAVE_UP'>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('webhook_once_per_event_uq').on(t.sourceEventId, t.departmentCode),
    index('webhook_due_idx').on(t.nextAttemptAt).where(sql`status = 'PENDING'`),
  ],
);

export const alerts = pgTable('alerts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  severity: text('severity').notNull(),
  source: text('source').notNull(),
  message: text('message').notNull(),
  ref: text('ref'),
  at: timestamp('at', { withTimezone: true }).notNull(),
});

/** Remembers which snapshot each result revision used, so the next one can be compared. */
export const knownRevisions = pgTable('known_revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  snapshotKey: text('snapshot_key').notNull(),
});
