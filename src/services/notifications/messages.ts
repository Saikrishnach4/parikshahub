// Creating, dispatching, sending and falling back. The rules:
//  - a notification is a row before it is a message (unique per channel);
//  - nothing is sent before its not_before time (results: the publication minute);
//  - an SMS with no delivery receipt after FALLBACK_AFTER_MS is followed by a WhatsApp
//    message (a different channel, so never a duplicate on the same channel).
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import { env, envInt } from '../../lib/config';
import { rows, type Db, type DbOrTx } from '../../lib/db';
import { httpJson } from '../../lib/http';
import { log } from '../../lib/logger';
import { enqueueJobs, sleep } from '../../lib/outbox';
import { contacts, notifications } from './schema';

export type Channel = 'SMS' | 'WHATSAPP';
export const FALLBACK_AFTER_MS = () => envInt('FALLBACK_AFTER_MS', 10 * 60_000);
const MESSAGES_PER_JOB = 50;

/** Creates one notification per applicant on `channel`; existing ones are left alone. */
export async function createNotifications(
  tx: DbOrTx,
  applicantIds: string[],
  input: { ref: string; text: string; channel: Channel; notBefore: Date },
): Promise<number> {
  let created = 0;
  for (let i = 0; i < applicantIds.length; i += 2000) {
    const inserted = await tx
      .insert(notifications)
      .values(applicantIds.slice(i, i + 2000).map((applicantId) => ({ applicantId, ref: input.ref, channel: input.channel, text: input.text, status: 'SCHEDULED' as const, notBefore: input.notBefore })))
      .onConflictDoNothing()
      .returning({ id: notifications.id });
    created += inserted.length;
  }
  return created;
}

/** Moves due SCHEDULED notifications into the send queues. */
export async function dispatchDue(db: Db, clock: Clock, limit = 20_000): Promise<number> {
  return db.transaction(async (tx) => {
    const due = await rows<{ id: string; channel: Channel }>(
      tx,
      sql`update notifications set status = 'QUEUED', queued_at = ${clock.now().toISOString()}
          where id in (select id from notifications where status = 'SCHEDULED' and not_before <= ${clock.now().toISOString()}
                       order by not_before limit ${limit} for update skip locked)
          returning id, channel`,
    );
    for (const channel of ['SMS', 'WHATSAPP'] as const) {
      const ids = due.filter((d) => d.channel === channel).map((d) => d.id);
      const jobs = [];
      for (let i = 0; i < ids.length; i += MESSAGES_PER_JOB) {
        jobs.push({ queue: channel === 'SMS' ? Queues.sms : Queues.whatsapp, type: 'notification.send', payload: { ids: ids.slice(i, i + MESSAGES_PER_JOB) } });
      }
      await enqueueJobs(tx, jobs);
    }
    return due.length;
  });
}

/**
 * A shared per-second limit across all sender replicas (Redis counter per second).
 * When the second's budget is spent we wait for the next second: the work waits
 * safely in the queue instead of flooding the vendor.
 */
export async function takeSendSlot(redis: Redis, channel: Channel, perSecond: number): Promise<void> {
  for (;;) {
    const second = Math.floor(Date.now() / 1000);
    const key = `ph:rate:${channel}:${second}`;
    const used = await redis.incr(key);
    if (used === 1) await redis.expire(key, 2);
    if (used <= perSecond) return;
    await sleep(1000 - (Date.now() % 1000) + 5);
  }
}

export interface SendDeps {
  db: Db;
  redis: Redis;
  clock: Clock;
}

/** Sends one job's worth of notifications. Already-sent rows are skipped, so redelivery is safe. */
export async function sendBatch(deps: SendDeps, channel: Channel, ids: string[]): Promise<void> {
  const vendorUrl = channel === 'SMS' ? env('SMS_VENDOR_URL', 'http://localhost:4002') : env('WHATSAPP_VENDOR_URL', 'http://localhost:4003');
  const receiptUrl = `${env('NOTIFICATIONS_INTERNAL_URL', 'http://notifications:3007')}/receipts/${channel.toLowerCase()}`;
  const perSecond = channel === 'SMS' ? envInt('SMS_RATE_PER_SEC', 100) : envInt('WHATSAPP_RATE_PER_SEC', 1000);
  const list = await deps.db
    .select({ n: notifications, phone: contacts.phone })
    .from(notifications)
    .innerJoin(contacts, eq(contacts.applicantId, notifications.applicantId))
    .where(and(inArray(notifications.id, ids), eq(notifications.status, 'QUEUED')));
  for (const { n, phone } of list) {
    for (;;) {
      await takeSendSlot(deps.redis, channel, perSecond);
      // The list was read a while ago (a job can wait on the rate limit for a minute).
      // Send only if the row is still waiting: it may have been sent by a redelivery, or removed by a reset.
      const stillQueued = await deps.db.select({ id: notifications.id }).from(notifications).where(and(eq(notifications.id, n.id), eq(notifications.status, 'QUEUED')));
      if (stillQueued.length === 0) break;
      const res = await httpJson<{ vendorMessageId?: string }>(`${vendorUrl}/messages`, {
        method: 'POST',
        body: { clientMessageId: n.id, to: phone, text: n.text, ref: n.ref, receiptUrl },
        timeoutMs: 5000,
      });
      if (res.status === 429) {
        await sleep(1000); // vendor says slow down: back off and try the same message again
        continue;
      }
      if (res.status >= 300) throw new Error(`${channel} vendor answered ${res.status}`); // retried with back-off
      await deps.db
        .update(notifications)
        .set({ status: 'SENT', vendorMessageId: res.body.vendorMessageId, sentAt: deps.clock.now() })
        .where(and(eq(notifications.id, n.id), eq(notifications.status, 'QUEUED')));
      break;
    }
  }
}

/** Delivery receipt from a vendor. Late or repeated receipts are harmless. */
export async function markDelivered(db: Db, clock: Clock, clientMessageId: string): Promise<void> {
  await db
    .update(notifications)
    .set({ status: 'DELIVERED', deliveredAt: clock.now() })
    .where(and(eq(notifications.id, clientMessageId), inArray(notifications.status, ['QUEUED', 'SENT'])));
}

/**
 * Finds SMS that were never confirmed delivered (silently dropped, or stuck)
 * and reaches those candidates on WhatsApp instead. Each SMS triggers this once.
 * Only SENT messages count: one still waiting in the rate-limited queue is not "unreached" yet.
 */
export async function fallbackUnreached(db: Db, clock: Clock): Promise<number> {
  return db.transaction(async (tx) => {
    const cutoff = new Date(clock.now().getTime() - FALLBACK_AFTER_MS()).toISOString();
    const stale = await rows<{ id: string; applicant_id: string; ref: string; text: string }>(
      tx,
      sql`update notifications set fallback_done = true
          where id in (select id from notifications
                       where channel = 'SMS' and not fallback_done and status = 'SENT'
                         and sent_at < ${cutoff}
                       limit 20000 for update skip locked)
          returning id, applicant_id, ref, text`,
    );
    let created = 0;
    const byRef = new Map<string, { text: string; ids: string[] }>();
    for (const s of stale) {
      const group = byRef.get(s.ref) ?? { text: s.text, ids: [] };
      group.ids.push(s.applicant_id);
      byRef.set(s.ref, group);
    }
    for (const [ref, group] of byRef) {
      created += await createNotifications(tx, group.ids, { ref, text: group.text, channel: 'WHATSAPP', notBefore: clock.now() });
    }
    if (created > 0) log.warn({ created }, 'SMS not confirmed; falling back to WhatsApp');
    return created;
  });
}
