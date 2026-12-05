// Writing to the outbox (inside a business transaction) and relaying it to RabbitMQ.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Broker } from './broker';
import { outbox, rows, type Db, type DbOrTx } from './db';
import { log } from './logger';
import type { Message } from './message';
import { currentTraceId } from './trace';

const producer = () => process.env.SERVICE_NAME ?? 'unknown';

export interface OutgoingEvent {
  type: string;
  version?: number;
  payload: unknown;
}

export interface OutgoingJob {
  queue: string;
  type: string;
  payload: unknown;
  /** 0 = bulk, 9 = urgent. Urgent jobs also skip back-pressure. */
  priority?: number;
}

export async function publishEvents(tx: DbOrTx, events: OutgoingEvent[], occurredAt = new Date()): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(outbox).values(
    events.map((e) => ({
      messageId: randomUUID(),
      kind: 'event' as const,
      destination: e.type,
      type: e.type,
      version: e.version ?? 1,
      payload: e.payload,
      traceId: currentTraceId(),
      occurredAt,
    })),
  );
}

export async function publishEvent(tx: DbOrTx, event: OutgoingEvent, occurredAt = new Date()): Promise<void> {
  await publishEvents(tx, [event], occurredAt);
}

export async function enqueueJobs(tx: DbOrTx, jobs: OutgoingJob[], occurredAt = new Date()): Promise<void> {
  if (jobs.length === 0) return;
  // Insert in slices so one huge bulk run does not build a giant statement.
  for (let i = 0; i < jobs.length; i += 1000) {
    await tx.insert(outbox).values(
      jobs.slice(i, i + 1000).map((j) => ({
        messageId: randomUUID(),
        kind: 'job' as const,
        destination: j.queue,
        type: j.type,
        version: 1,
        priority: j.priority ?? 0,
        payload: j.payload,
        traceId: currentTraceId(),
        occurredAt,
      })),
    );
  }
}

interface OutboxRow {
  id: number;
  message_id: string;
  kind: 'event' | 'job';
  destination: string;
  type: string;
  version: number;
  priority: number;
  payload: unknown;
  trace_id: string;
  occurred_at: Date;
}

export interface RelayOptions {
  batchSize?: number;
  /** Bulk jobs stop being released into a queue once it holds this many messages. */
  highWatermark?: number;
  idleDelayMs?: number;
}

/**
 * Publishes outbox rows. Several relays can run at once: rows are claimed with
 * FOR UPDATE SKIP LOCKED. If a relay crashes after publishing but before
 * marking rows published, they are published again; consumers deduplicate.
 *
 * Back-pressure: when a job queue is above the high watermark, bulk (priority < 5)
 * jobs for it stay in the outbox, which is durable, until the queue drains.
 */
export class OutboxRelay {
  private running = false;
  private saturated: string[] = [];
  private lastDepthCheck = 0;

  constructor(
    private db: Db,
    private broker: Broker,
    private options: RelayOptions = {},
  ) {}

  start(): void {
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const published = await this.relayOnce();
        if (published === 0) await sleep(this.options.idleDelayMs ?? 100);
      } catch (err) {
        log.error({ err }, 'outbox relay failed; will retry');
        await sleep(1000);
      }
    }
  }

  async relayOnce(): Promise<number> {
    await this.refreshSaturation();
    const batchSize = this.options.batchSize ?? 200;
    const blocked = this.saturated.length > 0 ? this.saturated : ['__none__'];
    return this.db.transaction(async (tx) => {
      const batch = await rows<OutboxRow>(
        tx,
        sql`select * from outbox
            where published_at is null
              and not (kind = 'job' and priority < 5 and destination in (${sql.join(blocked.map((q) => sql`${q}`), sql`, `)}))
            order by priority desc, id
            limit ${batchSize}
            for update skip locked`,
      );
      if (batch.length === 0) return 0;
      for (const row of batch) {
        const message: Message = {
          messageId: row.message_id,
          type: row.type,
          version: row.version,
          occurredAt: new Date(row.occurred_at).toISOString(),
          producer: producer(),
          traceId: row.trace_id,
          payload: row.payload,
        };
        if (row.kind === 'event') this.broker.publishEvent(message);
        else this.broker.sendJob(row.destination, message, row.priority);
      }
      await this.broker.confirm();
      await tx.execute(
        sql`update outbox set published_at = now() where id in (${sql.join(batch.map((r) => sql`${r.id}`), sql`, `)})`,
      );
      return batch.length;
    });
  }

  private async refreshSaturation(): Promise<void> {
    const watermark = this.options.highWatermark ?? 20_000;
    if (Date.now() - this.lastDepthCheck < 1000) return;
    this.lastDepthCheck = Date.now();
    const queues = await rows<{ destination: string }>(
      this.db,
      sql`select distinct destination from outbox where published_at is null and kind = 'job'`,
    );
    const saturated: string[] = [];
    for (const { destination } of queues) {
      const depth = await this.broker.depth(destination).catch(() => 0);
      if (depth >= watermark) saturated.push(destination);
    }
    if (saturated.join() !== this.saturated.join()) {
      log.info({ saturated }, 'outbox back-pressure changed');
    }
    this.saturated = saturated;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
