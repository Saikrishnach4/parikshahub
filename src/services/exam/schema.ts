// Exam owns centres, seats and admit cards.
import { sql } from 'drizzle-orm';
import { bigserial, boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, processedMessages } from '../../lib/db';

/** Copy of what allocation and admit cards need, built from registration and payment events. */
export const candidates = pgTable('candidates', {
  applicantId: text('applicant_id').primaryKey(),
  rollNo: text('roll_no').notNull().unique(),
  name: text('name').notNull(),
  districtPrefs: jsonb('district_prefs').$type<string[]>().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  appliedAt: text('applied_at').notNull(), // ISO text, so ordering is exactly what allocation sorts by
  photoKey: text('photo_key').notNull(),
  photoVersion: integer('photo_version').notNull(),
  feeSettled: boolean('fee_settled').notNull().default(false),
});

export const centres = pgTable('centres', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  district: text('district').notNull(),
  seats: integer('seats').notNull(),
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  scribeSeats: integer('scribe_seats').notNull(),
  status: text('status').$type<'ACTIVE' | 'CANCELLED'>().notNull().default('ACTIVE'),
  cancelReason: text('cancel_reason'),
});

/** One centre in one shift. The CHECK makes overfilling impossible even if code is wrong (invariant 2). */
export const slots = pgTable(
  'slots',
  {
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    capacity: integer('capacity').notNull(),
    allocated: integer('allocated').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.shift] }), check('slots_not_overfilled', sql`${t.allocated} >= 0 and ${t.allocated} <= ${t.capacity}`)],
);

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').$type<'FULL' | 'RELOCATION'>().notNull(),
  dryRun: boolean('dry_run').notNull().default(false),
  status: text('status').$type<'QUEUED' | 'RUNNING' | 'COMMITTED' | 'DRY_RUN_DONE' | 'FAILED'>().notNull(),
  cancelledCentreId: text('cancelled_centre_id'),
  inputHash: text('input_hash'),
  outputHash: text('output_hash'),
  allocated: integer('allocated'),
  unallocated: integer('unallocated'),
  moved: integer('moved'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

/** applicant_id is the primary key: each candidate holds exactly one seat (invariant 3). */
export const seats = pgTable(
  'seats',
  {
    applicantId: text('applicant_id').primaryKey(),
    rollNo: text('roll_no').notNull(),
    runId: uuid('run_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    groundFloor: boolean('ground_floor').notNull(),
    preferenceRank: integer('preference_rank').notNull(),
  },
  (t) => [uniqueIndex('seats_one_person_per_seat_uq').on(t.centreId, t.shift, t.seatNo)],
);

/** Audit trail of every seat move. */
export const seatChanges = pgTable('seat_changes', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  applicantId: text('applicant_id').notNull(),
  runId: uuid('run_id').notNull(),
  fromSlot: text('from_slot').notNull(),
  toSlot: text('to_slot').notNull(),
  reason: text('reason').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull(),
});

/**
 * Admit cards are versioned. At most one PENDING or READY card per candidate;
 * older versions stay as SUPERSEDED or WITHDRAWN so their QR codes say "invalid".
 */
export const admitCards = pgTable(
  'admit_cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    applicantId: text('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    version: integer('version').notNull(),
    status: text('status').$type<'PENDING' | 'READY' | 'SUPERSEDED' | 'WITHDRAWN'>().notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    photoKey: text('photo_key').notNull(),
    photoVersion: integer('photo_version').notNull(),
    urgent: boolean('urgent').notNull().default(false),
    pdfKey: text('pdf_key'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('admit_cards_version_uq').on(t.applicantId, t.version),
    uniqueIndex('admit_cards_one_valid_uq').on(t.applicantId).where(sql`status in ('PENDING', 'READY')`),
    index('admit_cards_pending_idx').on(t.enqueuedAt).where(sql`status = 'PENDING'`),
  ],
);
