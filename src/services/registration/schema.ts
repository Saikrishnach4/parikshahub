// Registration owns applicants, their photos and staff logins.
import { boolean, index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export { outbox, processedMessages } from '../../lib/db';

export const applicants = pgTable(
  'applicants',
  {
    id: text('id').primaryKey(),
    rollNo: text('roll_no').notNull().unique(),
    name: text('name').notNull(),
    dob: text('dob').notNull(), // YYYY-MM-DD
    phone: text('phone').notNull(),
    whatsappOptIn: boolean('whatsapp_opt_in').notNull().default(false),
    districtPrefs: jsonb('district_prefs').$type<string[]>().notNull(),
    departmentPrefs: jsonb('department_prefs').$type<string[]>().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    feeWaiver: boolean('fee_waiver').notNull().default(false),
    feeStatus: text('fee_status').notNull().default('UNPAID'),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
    photoKey: text('photo_key').notNull().default(''),
    photoVersion: integer('photo_version').notNull().default(0),
  },
  (t) => [index('applicants_applied_at_idx').on(t.appliedAt)],
);

/** Staff logins. Candidates log in with roll number + date of birth (decision D12). */
export const staffUsers = pgTable('staff_users', {
  username: text('username').primaryKey(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  departmentCode: text('department_code'),
  hubCode: text('hub_code'),
});
