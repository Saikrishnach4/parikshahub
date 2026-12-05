// Database helpers shared by every service.
// Each service has its OWN database and login; the tables below are created in each one.
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

/**
 * Transactional outbox. A service writes its state change and the message
 * announcing it in the same transaction, so they can never disagree.
 * A relay publishes unpublished rows to the broker afterwards.
 * Published rows are kept: they are this service's event history.
 */
export const outbox = pgTable(
  'outbox',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    messageId: uuid('message_id').notNull().unique(),
    kind: text('kind').$type<'event' | 'job'>().notNull(),
    /** Event type (routing key) for events, queue name for jobs. */
    destination: text('destination').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull().default(1),
    priority: integer('priority').notNull().default(0),
    payload: jsonb('payload').notNull(),
    traceId: text('trace_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [index('outbox_unpublished_idx').on(t.id).where(sql`published_at is null`)],
);

/** Idempotent consumers: a message ID is processed at most once per consumer. */
export const processedMessages = pgTable(
  'processed_messages',
  {
    consumer: text('consumer').notNull(),
    messageId: uuid('message_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.messageId] })],
);

export type Db = NodePgDatabase<Record<string, unknown>>;
/** A transaction handle. Same query API as Db. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

export function createDb(url: string, poolSize = 10): { db: Db; pool: Pool } {
  const pool = new Pool({ connectionString: url, max: poolSize });
  const db = drizzle(pool) as Db;
  return { db, pool };
}

/** Rows from a raw `sql` query, typed by the caller. */
export async function rows<T>(db: DbOrTx, query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query);
  return result.rows as T[];
}
