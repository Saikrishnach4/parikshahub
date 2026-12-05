// Scoring owns answer keys, objections, scores, normalisation and result revisions.
// Keys and normalisation are versioned rows, never code (architecture rule).
import { sql } from 'drizzle-orm';
import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { MarkedAnswer } from '../../contracts/events';
import type { KeyItem } from './marking';
import type { NormalisationParams } from './normalisation';

export { outbox, processedMessages } from '../../lib/db';

export const candidates = pgTable('candidates', {
  applicantId: text('applicant_id').primaryKey(),
  rollNo: text('roll_no').notNull().unique(),
  dob: text('dob').notNull(),
  departmentPrefs: jsonb('department_prefs').$type<string[]>().notNull(),
});

/** Released sheets from scanning. `withdrawn` when scanning later flags one (for example, absent). */
export const sheets = pgTable(
  'sheets',
  {
    sheetId: uuid('sheet_id').primaryKey(),
    applicantId: text('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    answers: jsonb('answers').$type<MarkedAnswer[]>().notNull(),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    readMethod: text('read_method').notNull(),
    eventVersion: integer('event_version').notNull(),
    withdrawn: boolean('withdrawn').notNull().default(false),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('scoring_sheets_shift_idx').on(t.shift)],
);

export const shiftClosures = pgTable('shift_closures', {
  shift: integer('shift').primaryKey(),
  sheetCount: integer('sheet_count').notNull(),
  manifestHash: text('manifest_hash').notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
});

export const answerKeys = pgTable(
  'answer_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    stage: text('stage').$type<'PROVISIONAL' | 'FINAL'>().notNull(),
    items: jsonb('items').$type<KeyItem[]>().notNull(),
    note: text('note').notNull(),
    objectionDeadline: timestamp('objection_deadline', { withTimezone: true }),
    publishedBy: text('published_by').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('answer_keys_shift_version_uq').on(t.shift, t.version)],
);

/** One score per sheet per key version. The primary key makes "scored twice" impossible. */
export const scores = pgTable(
  'scores',
  {
    sheetId: uuid('sheet_id').notNull(),
    keyId: uuid('key_id').notNull(),
    rawQuarters: integer('raw_quarters').notNull(), // raw marks x 4, exact
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    multiple: integer('multiple').notNull(),
    dropped: integer('dropped').notNull(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyId] }), index('scores_key_idx').on(t.keyId)],
);

/** Re-scoring a shift against a key, split into chunks so a crashed worker repeats little. */
export const scoringRuns = pgTable('scoring_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  keyId: uuid('key_id').notNull(),
  shift: integer('shift').notNull(),
  totalSheets: integer('total_sheets').notNull(),
  totalChunks: integer('total_chunks').notNull(),
  status: text('status').$type<'RUNNING' | 'DONE'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export const scoringChunks = pgTable(
  'scoring_chunks',
  {
    runId: uuid('run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    sheetIds: jsonb('sheet_ids').$type<string[]>().notNull(),
    status: text('status').$type<'PENDING' | 'DONE'>().notNull(),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull(),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] }), index('scoring_chunks_pending_idx').on(t.status).where(sql`status = 'PENDING'`)],
);

export const objections = pgTable(
  'objections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicantId: text('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    question: integer('question').notNull(),
    keyId: uuid('key_id').notNull(),
    claim: text('claim').notNull(),
    proposed: jsonb('proposed').$type<string[]>().notNull(),
    status: text('status').$type<'FILED' | 'PAID' | 'UPHELD' | 'REJECTED'>().notNull(),
    refunded: boolean('refunded').notNull().default(false),
    filedAt: timestamp('filed_at', { withTimezone: true }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: text('decided_by'),
  },
  (t) => [uniqueIndex('objections_one_per_question_uq').on(t.applicantId, t.keyId, t.question)],
);

export const posts = pgTable('posts', {
  departmentCode: text('department_code').primaryKey(),
  posts: integer('posts').notNull(),
});

export const normalisationVersions = pgTable('normalisation_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  version: integer('version').notNull().unique(),
  keyIds: jsonb('key_ids').$type<Record<string, string>>().notNull(),
  params: jsonb('params').$type<NormalisationParams>().notNull(),
  formula: text('formula').notNull(),
  inputsHash: text('inputs_hash').notNull(),
  sheetCount: integer('sheet_count').notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const normalisedMarks = pgTable(
  'normalised_marks',
  {
    normalisationId: uuid('normalisation_id').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    applicantId: text('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    keyId: uuid('key_id').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    normalised: doublePrecision('normalised').notNull(),
  },
  (t) => [primaryKey({ columns: [t.normalisationId, t.sheetId] })],
);

/**
 * A published result is a numbered revision. A correction is a new revision with
 * a reason; old revisions are never edited (invariant 7).
 */
export const resultRevisions = pgTable('result_revisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  revisionNo: integer('revision_no').notNull().unique(),
  normalisationId: uuid('normalisation_id').notNull(),
  reason: text('reason').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  status: text('status').$type<'BUILDING' | 'STAGED' | 'FAILED'>().notNull(),
  postsSnapshot: jsonb('posts_snapshot').$type<Record<string, number>>().notNull(),
  provisionalKeyIds: jsonb('provisional_key_ids').$type<Record<string, string>>().notNull(),
  snapshotKey: text('snapshot_key'),
  snapshotSha256: text('snapshot_sha256'),
  entryCount: integer('entry_count'),
  error: text('error'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const meritEntries = pgTable(
  'merit_entries',
  {
    revisionId: uuid('revision_id').notNull(),
    applicantId: text('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    rank: integer('rank').notNull(),
    entry: jsonb('entry').notNull(),
  },
  (t) => [primaryKey({ columns: [t.revisionId, t.applicantId] }), index('merit_rank_idx').on(t.revisionId, t.rank)],
);
