// Scanning owns uploads, sheet images (by key), reading results, human review and attendance.
import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { MarkedAnswer } from '../../contracts/events';

export { outbox, processedMessages } from '../../lib/db';

/** Roll number -> applicant, from applicant.registered. */
export const rolls = pgTable('rolls', {
  rollNo: text('roll_no').primaryKey(),
  applicantId: text('applicant_id').notNull(),
});

/** What a hub said it would upload. Same batch ID with a different manifest is refused. */
export const batches = pgTable('batches', {
  batchId: text('batch_id').primaryKey(),
  hubCode: text('hub_code').notNull(),
  manifestHash: text('manifest_hash').notNull(),
  sheetCount: integer('sheet_count').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const batchSheets = pgTable(
  'batch_sheets',
  {
    batchId: text('batch_id').notNull(),
    serial: text('serial').notNull(),
    sha256: text('sha256').notNull(),
    received: boolean('received').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.serial] })],
);

/**
 * One row per physical sheet, keyed by its printed serial. However many times
 * or by however many hubs it is uploaded, it exists once (invariant 4).
 *
 * readState: UPLOADED -> READ | NEEDS_REVIEW | CORRUPT;  a person moves NEEDS_REVIEW/CORRUPT -> READ.
 *            DUPLICATE_CONFLICT and VOID are for a second sheet claiming the same roll and shift.
 * release:   HELD_NO_ATTENDANCE | HELD_ABSENT | RELEASED (sent to scoring) | HELD_UNKNOWN_ROLL
 */
export const sheets = pgTable(
  'sheets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serial: text('serial').notNull().unique(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    firstBatchId: text('first_batch_id').notNull(),
    readState: text('read_state').$type<'UPLOADED' | 'READ' | 'NEEDS_REVIEW' | 'CORRUPT' | 'DUPLICATE_CONFLICT' | 'VOID'>().notNull(),
    release: text('release').$type<'NONE' | 'HELD_NO_ATTENDANCE' | 'HELD_ABSENT' | 'HELD_UNKNOWN_ROLL' | 'RELEASED'>().notNull().default('NONE'),
    rollNo: text('roll_no'),
    shift: integer('shift'),
    answers: jsonb('answers').$type<MarkedAnswer[]>(),
    ambiguous: jsonb('ambiguous').$type<number[]>(),
    readMethod: text('read_method').$type<'MACHINE' | 'HUMAN'>(),
    detail: text('detail'),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    index('sheets_roll_shift_idx').on(t.rollNo, t.shift),
    index('sheets_open_idx').on(t.readState).where(sql`read_state <> 'READ'`),
  ],
);

/** Every upload attempt, including duplicates, for audit. */
export const uploads = pgTable('uploads', {
  id: uuid('id').primaryKey().defaultRandom(),
  batchId: text('batch_id').notNull(),
  serial: text('serial').notNull(),
  sha256: text('sha256').notNull(),
  outcome: text('outcome').$type<'NEW' | 'DUPLICATE' | 'REPLACED_CORRUPT' | 'CONFLICT'>().notNull(),
  at: timestamp('at', { withTimezone: true }).notNull(),
});

/** Latest attendance per candidate and shift, by the time the centre recorded it (not when it arrived). */
export const attendance = pgTable(
  'attendance',
  {
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    status: text('status').$type<'PRESENT' | 'ABSENT'>().notNull(),
    centreCode: text('centre_code').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.rollNo, t.shift] })],
);

export const shiftClosures = pgTable('shift_closures', {
  shift: integer('shift').primaryKey(),
  sheetCount: integer('sheet_count').notNull(),
  manifestHash: text('manifest_hash').notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
  closedBy: text('closed_by').notNull(),
  note: text('note'),
});
