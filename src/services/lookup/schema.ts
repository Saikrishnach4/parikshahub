// Lookup owns read models only. Everything here is rebuilt from events and
// result snapshots, so it can be dropped and replayed, and it keeps serving
// when the services that produced the data are down.
import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

export { outbox, processedMessages } from '../../lib/db';

export const people = pgTable('people', {
  applicantId: text('applicant_id').primaryKey(),
  rollNo: text('roll_no').notNull().unique(),
  name: text('name').notNull(),
  dob: text('dob').notNull(),
});

/** The candidate's current admit card, whatever its state. Only a newer version replaces it. */
export const admitStatus = pgTable(
  'admit_status',
  {
    applicantId: text('applicant_id').primaryKey(),
    cardId: text('card_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').$type<'QUEUED' | 'READY'>().notNull(),
    queuedSeq: bigint('queued_seq', { mode: 'number' }).notNull(),
    urgent: boolean('urgent').notNull(),
    centreCode: text('centre_code').notNull(),
    centreName: text('centre_name').notNull(),
    district: text('district').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    pdfKey: text('pdf_key'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('admit_status_queue_idx').on(t.status, t.urgent, t.queuedSeq)],
);

/** Every card ever issued, for QR checks. INVALID is final. */
export const cardValidity = pgTable('card_validity', {
  cardId: text('card_id').primaryKey(),
  applicantId: text('applicant_id').notNull(),
  rollNo: text('roll_no').notNull(),
  version: integer('version').notNull(),
  status: text('status').$type<'QUEUED' | 'VALID' | 'INVALID'>().notNull(),
  reason: text('reason'),
  centreCode: text('centre_code').notNull(),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
});

export const revisions = pgTable('revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  revisionId: text('revision_id').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  status: text('status').$type<'LOADING' | 'LOADED' | 'FAILED'>().notNull(),
  snapshotKey: text('snapshot_key').notNull(),
  snapshotSha256: text('snapshot_sha256').notNull(),
  entryCount: integer('entry_count').notNull(),
  loadedAt: timestamp('loaded_at', { withTimezone: true }),
});

export const results = pgTable(
  'results',
  {
    revisionNo: integer('revision_no').notNull(),
    rollNo: text('roll_no').notNull(),
    rank: integer('rank').notNull(),
    selectedFor: text('selected_for'),
    entry: jsonb('entry').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revisionNo, t.rollNo] }),
    index('results_selected_idx').on(t.revisionNo, t.selectedFor, t.rank).where(sql`selected_for is not null`),
  ],
);
