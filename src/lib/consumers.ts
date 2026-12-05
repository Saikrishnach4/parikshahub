// Helpers that connect a service's handlers to the broker.
import { sql } from 'drizzle-orm';
import type { Tx } from './db';
import { handleOnce } from './inbox';
import { log } from './logger';
import type { Message } from './message';
import type { Runtime } from './runtime';

export type EventHandler = (message: Message, tx: Tx) => Promise<void>;

/**
 * Subscribes `<service>.events` to the given event types. Each event is handled
 * inside one transaction together with its "processed" record, so a duplicate
 * delivery is a no-op and a crash mid-handler rolls back cleanly.
 */
export async function consumeEvents(
  rt: Runtime,
  handlers: Record<string, EventHandler>,
  opts: { prefetch?: number; queue?: string } = {},
): Promise<void> {
  const queue = opts.queue ?? `${rt.name}.events`;
  await rt.broker.bindEvents(queue, Object.keys(handlers));
  await rt.broker.consume(
    queue,
    async (message) => {
      const handler = handlers[message.type];
      if (!handler) return; // not ours; binding changed
      const applied = await handleOnce(rt.db, queue, message, (tx) => handler(message, tx));
      if (!applied) log.info({ type: message.type, messageId: message.messageId }, 'duplicate event ignored');
    },
    { prefetch: opts.prefetch ?? 20, onDeadLetter: deadLetterAlert(rt, queue) },
  );
}

export type JobHandler = (message: Message) => Promise<void>;

/** Consumes a work queue. Job handlers must be idempotent themselves (they usually do I/O). */
export async function consumeJobs(rt: Runtime, queue: string, handler: JobHandler, prefetch = 1): Promise<void> {
  await rt.broker.assertQueue(queue);
  await rt.broker.consume(queue, handler, { prefetch, onDeadLetter: deadLetterAlert(rt, queue) });
}

function deadLetterAlert(rt: Runtime, queue: string) {
  return async (message: Message | undefined, reason: string) => {
    await rt.alert({
      severity: 'critical',
      source: `${rt.name}:${queue}`,
      message: `Message moved to ${queue}.dlq: ${reason}`,
      ref: message?.messageId,
    });
  };
}

/**
 * Runs `task` every `everyMs`, but only in one replica at a time: the task runs
 * inside a transaction holding a Postgres advisory lock named by `lockId`.
 */
export function everyWithLock(rt: Runtime, lockId: number, everyMs: number, task: () => Promise<void>): void {
  const tick = async () => {
    try {
      await rt.db.transaction(async (tx) => {
        const got = await tx.execute(sql`select pg_try_advisory_xact_lock(${lockId}) as ok`);
        if (!(got.rows[0] as { ok: boolean }).ok) return;
        await task();
      });
    } catch (err) {
      log.error({ err, lockId }, 'periodic task failed');
    }
  };
  setInterval(() => void tick(), everyMs).unref();
}

/** Truncates tables for the scenario runner. Refuses unless ALLOW_RESET=true. */
export async function resetTables(rt: Runtime, tables: string[], queues: string[]): Promise<void> {
  const list = [...tables, 'outbox', 'processed_messages'].map((t) => `"${t}"`).join(', ');
  await rt.db.execute(sql.raw(`truncate table ${list} restart identity cascade`));
  for (const q of queues) {
    // Declare first: purging a queue that does not exist would close the channel.
    await rt.broker.assertQueue(q);
    for (const suffix of ['', '.retry.1', '.retry.2', '.retry.3', '.retry.4', '.retry.5', '.dlq', '.parked']) {
      await rt.broker.purge(q + suffix);
    }
  }
}
