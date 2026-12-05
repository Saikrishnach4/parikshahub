// Signed department notifications, retried until delivered (up to 72 hours).
// How a department verifies them is documented in docs/events.md.
import { and, eq, sql } from 'drizzle-orm';
import type { Clock } from '../../lib/clock';
import { env } from '../../lib/config';
import { rows, type Db } from '../../lib/db';
import { sign } from '../../lib/hmac';
import { log } from '../../lib/logger';
import { departmentSecret } from './department-secrets';
import { departments, webhookDeliveries } from './schema';

export const GIVE_UP_AFTER_MS = 72 * 3600_000;

/** 30 s, 1 min, 2 min, ... capped at 1 hour. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** (attempt - 1), 3600_000);
}

interface Due {
  id: string;
  department_code: string;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
  not_before: Date;
}

/** Delivers due webhooks. Rows are claimed with SKIP LOCKED, so a slow delivery never blocks the others. */
export async function deliverDue(db: Db, clock: Clock, limit = 50): Promise<number> {
  const seed = env('DEPARTMENT_SECRET_SEED', 'local-department-seed');
  return db.transaction(async (tx) => {
    const now = clock.now();
    const due = await rows<Due>(
      tx,
      sql`select id, department_code, payload, attempts, created_at, not_before from webhook_deliveries
          where status = 'PENDING' and next_attempt_at <= ${now.toISOString()} and not_before <= ${now.toISOString()}
          order by revision_no, next_attempt_at limit ${limit} for update skip locked`,
    );
    for (const d of due) {
      const [dept] = await tx.select().from(departments).where(eq(departments.code, d.department_code));
      const body = JSON.stringify(d.payload);
      const timestamp = String(Math.floor(now.getTime() / 1000));
      let error: string | null = null;
      try {
        if (!dept) throw new Error(`no webhook registered for ${d.department_code}`);
        const res = await fetch(dept.webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ph-event-id': d.id,
            'x-ph-timestamp': timestamp,
            'x-ph-signature': sign(departmentSecret(seed, d.department_code), timestamp, body),
          },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = String((err as Error).message ?? err);
      }
      const attempts = d.attempts + 1;
      if (!error) {
        await tx.update(webhookDeliveries).set({ status: 'DELIVERED', attempts, deliveredAt: now, lastError: null }).where(eq(webhookDeliveries.id, d.id));
        continue;
      }
      const givingUp = now.getTime() - new Date(d.not_before).getTime() > GIVE_UP_AFTER_MS;
      await tx
        .update(webhookDeliveries)
        .set({ status: givingUp ? 'GAVE_UP' : 'PENDING', attempts, lastError: error, nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)) })
        .where(and(eq(webhookDeliveries.id, d.id)));
      if (givingUp) log.error({ department: d.department_code, id: d.id }, 'gave up delivering department webhook; department must pull');
    }
    return due.length;
  });
}
