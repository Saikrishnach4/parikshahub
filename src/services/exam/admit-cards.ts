// Admit card lifecycle: queue, render, supersede.
// A card goes PENDING -> READY once; a replaced card goes to SUPERSEDED and its
// QR code reports "invalid" from then on (invariant 8).
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Events, type AdmitCardRef } from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import type { Clock } from '../../lib/clock';
import { env } from '../../lib/config';
import { rows, type Db, type Tx } from '../../lib/db';
import { log } from '../../lib/logger';
import { enqueueJobs, publishEvents } from '../../lib/outbox';
import type { ObjectStore } from '../../lib/s3';
import { renderAdmitCard } from './pdf';
import { admitCards } from './schema';

/** Cards per render job. Small enough that a crash repeats little work. */
export const CARDS_PER_JOB = 50;
export const BULK_PRIORITY = 0;
export const URGENT_PRIORITY = 9;

interface CardRow {
  id: string;
  seq: number;
  applicant_id: string;
  roll_no: string;
  version: number;
  centre_id: string;
  centre_code: string;
  centre_name: string;
  district: string;
  shift: number;
  seat_no: number;
  urgent: boolean;
}

function cardRef(r: CardRow): AdmitCardRef {
  return {
    cardId: r.id,
    applicantId: r.applicant_id,
    rollNo: r.roll_no,
    version: r.version,
    centreCode: r.centre_code,
    centreName: r.centre_name,
    district: r.district,
    shift: r.shift,
    seatNo: r.seat_no,
  };
}

/** Announces cards as queued and creates their render jobs (in the caller's transaction). */
async function queueCards(tx: Tx, cards: CardRow[], priority: number): Promise<void> {
  const jobs = [];
  for (let i = 0; i < cards.length; i += CARDS_PER_JOB) {
    jobs.push({
      queue: Queues.admitCards,
      type: 'admit-card.render',
      priority,
      payload: { cardIds: cards.slice(i, i + CARDS_PER_JOB).map((c) => c.id) },
    });
  }
  await enqueueJobs(tx, jobs);
  const events = [];
  for (let i = 0; i < cards.length; i += 500) {
    events.push({
      type: Events.AdmitCardsQueued,
      payload: {
        batchId: cards[i].id,
        cards: cards.slice(i, i + 500).map((c) => ({ ...cardRef(c), queuedSeq: c.seq, urgent: c.urgent })),
      },
    });
  }
  await publishEvents(tx, events);
}

const cardWithCentre = sql`
  select ac.id, ac.seq, ac.applicant_id, ac.roll_no, ac.version, ac.centre_id, c.code as centre_code,
         c.name as centre_name, c.district, ac.shift, ac.seat_no, ac.urgent
  from admit_cards ac join centres c on c.id = ac.centre_id`;

/**
 * Bulk run: one PENDING card for every seated candidate who has no valid card.
 * Runs in one transaction; the render jobs are released by the outbox relay
 * at the pace the queue can take (back-pressure).
 */
export async function queueBulkGeneration(db: Db, clock: Clock): Promise<number> {
  return db.transaction(async (tx) => {
    const now = clock.now().toISOString();
    const inserted = await rows<{ id: string }>(
      tx,
      sql`insert into admit_cards (applicant_id, roll_no, version, status, centre_id, shift, seat_no, photo_key, photo_version, urgent, created_at, enqueued_at)
          select s.applicant_id, s.roll_no,
                 coalesce((select max(version) from admit_cards old where old.applicant_id = s.applicant_id), 0) + 1,
                 'PENDING', s.centre_id, s.shift, s.seat_no, c.photo_key, c.photo_version, false, ${now}, ${now}
          from seats s join candidates c on c.applicant_id = s.applicant_id
          where not exists (select 1 from admit_cards v where v.applicant_id = s.applicant_id and v.status in ('PENDING', 'READY'))
          order by s.centre_id, s.shift, s.seat_no
          returning id`,
    );
    if (inserted.length === 0) return 0;
    // Page through the new cards so a 9 lakh run never sits in memory at once.
    let afterSeq = 0;
    const ids = new Set(inserted.map((r) => r.id));
    for (;;) {
      const page = await rows<CardRow>(
        tx,
        sql`${cardWithCentre} where ac.status = 'PENDING' and ac.created_at = ${now} and ac.seq > ${afterSeq} order by ac.seq limit 5000`,
      );
      if (page.length === 0) break;
      await queueCards(tx, page.filter((c) => ids.has(c.id)), BULK_PRIORITY);
      afterSeq = page[page.length - 1].seq;
    }
    log.info({ cards: inserted.length }, 'bulk admit card generation queued');
    return inserted.length;
  });
}

/**
 * Replaces the valid card of each applicant with a new version (new seat or new
 * photo). The new card jumps the bulk queue with `priority`.
 */
export async function supersedeCards(tx: Tx, clock: Clock, applicantIds: string[], reason: string, priority = URGENT_PRIORITY): Promise<number> {
  if (applicantIds.length === 0) return 0;
  const now = clock.now();
  const old = await tx
    .update(admitCards)
    .set({ status: 'SUPERSEDED', reason })
    .where(and(inArray(admitCards.applicantId, applicantIds), inArray(admitCards.status, ['PENDING', 'READY'])))
    .returning();
  if (old.length === 0) return 0;
  await publishEvents(tx, [
    {
      type: Events.AdmitCardsInvalidated,
      payload: { cards: old.map((c) => ({ cardId: c.id, applicantId: c.applicantId, version: c.version, reason })) },
    },
  ]);
  const created = await rows<{ id: string }>(
    tx,
    sql`insert into admit_cards (applicant_id, roll_no, version, status, centre_id, shift, seat_no, photo_key, photo_version, urgent, reason, created_at, enqueued_at)
        select s.applicant_id, s.roll_no,
               (select max(version) from admit_cards old where old.applicant_id = s.applicant_id) + 1,
               'PENDING', s.centre_id, s.shift, s.seat_no, c.photo_key, c.photo_version, true, ${reason}, ${now.toISOString()}, ${now.toISOString()}
        from seats s join candidates c on c.applicant_id = s.applicant_id
        where s.applicant_id in (${sql.join(old.map((c) => sql`${c.applicantId}`), sql`, `)})
        returning id`,
  );
  const cards = await rows<CardRow>(
    tx,
    sql`${cardWithCentre} where ac.id in (${sql.join(created.map((c) => sql`${c.id}`), sql`, `)}) order by ac.seq`,
  );
  await queueCards(tx, cards, priority);
  return cards.length;
}

export interface RenderDeps {
  db: Db;
  clock: Clock;
  store: ObjectStore;
  /** Lets the scenario runner kill this worker in the middle of a job. */
  beforeCommit?: () => Promise<void>;
}

/**
 * Renders a batch of cards. Already-READY or superseded cards are skipped, so a
 * redelivered job does not duplicate anything. The PDF key is the card ID, so a
 * re-render after a crash overwrites the same file.
 */
export async function renderCards(deps: RenderDeps, cardIds: string[]): Promise<number> {
  const pending = await rows<CardRow & { name: string; photo_key: string; ground_floor: boolean }>(
    deps.db,
    sql`select ac.id, ac.seq, ac.applicant_id, ac.roll_no, ac.version, ac.centre_id, c.code as centre_code,
               c.name as centre_name, c.district, ac.shift, ac.seat_no, ac.urgent, ac.photo_key, cand.name,
               coalesce(s.ground_floor, false) as ground_floor
        from admit_cards ac
        join centres c on c.id = ac.centre_id
        join candidates cand on cand.applicant_id = ac.applicant_id
        left join seats s on s.applicant_id = ac.applicant_id
        where ac.id in (${sql.join(cardIds.map((id) => sql`${id}`), sql`, `)}) and ac.status = 'PENDING'`,
  );
  if (pending.length === 0) return 0;
  const publicUrl = env('PUBLIC_URL', 'http://localhost:8080');
  const done: Array<{ row: (typeof pending)[number]; pdfKey: string }> = [];
  for (const row of pending) {
    const photo = row.photo_key ? await deps.store.get(row.photo_key).catch(() => undefined) : undefined;
    const pdf = await renderAdmitCard({
      cardId: row.id,
      version: row.version,
      rollNo: row.roll_no,
      name: row.name,
      centreName: row.centre_name,
      centreCode: row.centre_code,
      district: row.district,
      shift: row.shift,
      seatNo: row.seat_no,
      groundFloor: row.ground_floor,
      verifyUrl: `${publicUrl}/verify/${row.id}`,
      photo,
    });
    const pdfKey = `admit-cards/${row.applicant_id}/${row.id}.pdf`;
    await deps.store.put(pdfKey, pdf, 'application/pdf');
    done.push({ row, pdfKey });
  }
  if (deps.beforeCommit) await deps.beforeCommit();

  return deps.db.transaction(async (tx) => {
    const issuedAt = deps.clock.now();
    const ready: typeof done = [];
    for (const item of done) {
      // Conditional: only a card that is still PENDING becomes READY.
      const updated = await tx
        .update(admitCards)
        .set({ status: 'READY', pdfKey: item.pdfKey, readyAt: issuedAt })
        .where(and(eq(admitCards.id, item.row.id), eq(admitCards.status, 'PENDING')))
        .returning({ id: admitCards.id });
      if (updated.length > 0) ready.push(item);
    }
    if (ready.length > 0) {
      await publishEvents(tx, [
        {
          type: Events.AdmitCardsIssued,
          payload: { cards: ready.map((r) => ({ ...cardRef(r.row), pdfKey: r.pdfKey, issuedAt: issuedAt.toISOString() })) },
        },
      ]);
    }
    return ready.length;
  });
}

/**
 * Safety net for "no gaps": any card still PENDING long after it was queued
 * (its job was dead-lettered or lost) is queued again.
 */
export async function requeueStuckCards(db: Db, clock: Clock, olderThanMs: number): Promise<number> {
  return db.transaction(async (tx) => {
    const cutoff = new Date(clock.now().getTime() - olderThanMs).toISOString();
    const stuck = await rows<CardRow>(
      tx,
      sql`${cardWithCentre} where ac.status = 'PENDING' and ac.enqueued_at < ${cutoff} order by ac.seq limit 5000`,
    );
    if (stuck.length === 0) return 0;
    await tx
      .update(admitCards)
      .set({ enqueuedAt: clock.now() })
      .where(inArray(admitCards.id, stuck.map((c) => c.id)));
    await enqueueJobs(
      tx,
      chunk(stuck.map((c) => c.id), CARDS_PER_JOB).map((cardIds) => ({ queue: Queues.admitCards, type: 'admit-card.render', priority: 5, payload: { cardIds } })),
    );
    log.warn({ cards: stuck.length }, 're-queued stuck admit cards');
    return stuck.length;
  });
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
