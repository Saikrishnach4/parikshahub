// Lookup API: result lookups, admit card status and QR checks.
// It reads only its own database and Redis, so it keeps working at peak even
// when scoring, exam and everything else are stopped.
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import type { Clock } from '../../lib/clock';
import { config } from '../../lib/config';
import { resetTables } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { caller, requireRole } from '../../lib/http';
import { log } from '../../lib/logger';
import type { Runtime } from '../../lib/runtime';
import { admitStatus, cardValidity, people, results, revisions } from './schema';

/**
 * Which revisions are visible right now: LOADED and publish time reached.
 * Refreshed every 200 ms; every replica uses the same shared clock, so they all
 * flip at the same moment.
 */
class Visibility {
  private loaded: Array<{ revisionNo: number; publishAt: number; reason: string }> = [];

  constructor(private rt: Runtime) {}

  start(): void {
    const refresh = async () => {
      try {
        const list = await this.rt.db.select().from(revisions).where(eq(revisions.status, 'LOADED')).orderBy(revisions.revisionNo);
        this.loaded = list.map((r) => ({ revisionNo: r.revisionNo, publishAt: r.publishAt.getTime(), reason: r.reason }));
      } catch (err) {
        log.warn({ err: String(err) }, 'could not refresh revisions; keeping the last known list');
      }
    };
    void refresh();
    setInterval(() => void refresh(), 200).unref();
  }

  visible(clock: Clock) {
    const now = clock.now().getTime();
    return this.loaded.filter((r) => r.publishAt <= now);
  }

  nextAnnounced(clock: Clock) {
    const now = clock.now().getTime();
    return this.loaded.find((r) => r.publishAt > now);
  }
}

export function registerRoutes(app: Express, rt: Runtime): void {
  const visibility = new Visibility(rt);
  visibility.start();

  async function personByRoll(rollNo: string) {
    const cacheKey = `ph:person:${rollNo}`;
    const cached = await rt.redis.get(cacheKey).catch(() => null);
    if (cached) return JSON.parse(cached) as typeof people.$inferSelect;
    const [p] = await rt.db.select().from(people).where(eq(people.rollNo, rollNo));
    if (p) await rt.redis.set(cacheKey, JSON.stringify(p), 'EX', 3600).catch(() => undefined);
    return p;
  }

  /** Roll number + date of birth, or a logged-in candidate asking about themselves. */
  async function authorise(req: Parameters<Parameters<Express['get']>[1]>[0], rollNo: string) {
    const who = caller(req);
    const person = await personByRoll(rollNo);
    if (!person) throw new HttpError(404, 'Unknown roll number or date of birth', 'not_found');
    if (who?.role === 'candidate' && who.rollNo === rollNo) return person;
    if (who?.role === 'helpdesk' || who?.role === 'controller') return person;
    if (String(req.query.dob ?? '') !== person.dob) throw new HttpError(404, 'Unknown roll number or date of birth', 'not_found');
    return person;
  }

  async function entryFor(revisionNo: number, rollNo: string): Promise<Record<string, unknown> | null> {
    const cacheKey = `ph:result:${revisionNo}:${rollNo}`;
    const cached = await rt.redis.get(cacheKey).catch(() => null);
    if (cached) return cached === 'null' ? null : JSON.parse(cached);
    const [row] = await rt.db.select().from(results).where(and(eq(results.revisionNo, revisionNo), eq(results.rollNo, rollNo)));
    const value = row ? (row.entry as Record<string, unknown>) : null;
    await rt.redis.set(cacheKey, JSON.stringify(value), 'EX', 6 * 3600).catch(() => undefined);
    return value;
  }

  app.get('/results/:rollNo', async (req, res) => {
    const person = await authorise(req, req.params.rollNo);
    const visible = visibility.visible(rt.clock);
    if (visible.length === 0) {
      const next = visibility.nextAnnounced(rt.clock);
      res.status(404).json({ error: 'not_published', message: next ? `Results will be published at ${new Date(next.publishAt).toISOString()}` : 'Results are not published yet' });
      return;
    }
    // Every visible revision, newest first, so the candidate sees each correction and why.
    const history = [];
    for (const r of [...visible].reverse()) {
      const entry = await entryFor(r.revisionNo, person.rollNo);
      history.push({ revisionNo: r.revisionNo, reason: r.reason, publishedAt: new Date(r.publishAt).toISOString(), entry });
    }
    res.setHeader('cache-control', 'private, max-age=30');
    res.json({ rollNo: person.rollNo, name: person.name, current: history[0], revisions: history });
  });

  app.get('/admit-cards/:rollNo', async (req, res) => {
    const person = await authorise(req, req.params.rollNo);
    const [status] = await rt.db.select().from(admitStatus).where(eq(admitStatus.applicantId, person.applicantId));
    if (!status) {
      res.json({ status: 'NOT_QUEUED', message: 'Admit cards have not been released for you yet.' });
      return;
    }
    if (status.status === 'READY') {
      res.json({ status: 'READY', version: status.version, centre: `${status.centreName} (${status.centreCode})`, district: status.district, shift: status.shift, seatNo: status.seatNo, downloadUrl: await rt.store.downloadUrl(status.pdfKey!) });
      return;
    }
    // Where is mine? Urgent cards go first, then by queue order. Cached for 5 s per candidate.
    const cacheKey = `ph:admit-pos:${person.applicantId}`;
    let ahead = Number(await rt.redis.get(cacheKey).catch(() => null));
    if (!ahead) {
      const [row] = await rows<{ n: number }>(
        rt.db,
        sql`select count(*)::int as n from admit_status
            where status = 'QUEUED' and ((urgent and not ${status.urgent}) or (urgent = ${status.urgent} and queued_seq < ${status.queuedSeq}))`,
      );
      ahead = row.n;
      await rt.redis.set(cacheKey, String(ahead), 'EX', 5).catch(() => undefined);
    }
    res.json({ status: 'QUEUED', version: status.version, ahead, message: `Your admit card is being prepared. About ${ahead} cards are ahead of yours.` });
  });

  /** QR check. Public, so it shows validity and the seat, never name or photo (invariant 10). */
  app.get('/verify/:cardId', async (req, res) => {
    const [card] = await rt.db.select().from(cardValidity).where(eq(cardValidity.cardId, req.params.cardId));
    if (!card) {
      res.status(404).json({ valid: false, status: 'UNKNOWN', message: 'No such admit card' });
      return;
    }
    res.json({
      valid: card.status === 'VALID',
      status: card.status,
      message: card.status === 'INVALID' ? `This card is no longer valid: ${card.reason}` : card.status === 'QUEUED' ? 'Card not issued yet' : 'Valid admit card',
      rollNo: card.rollNo,
      version: card.version,
      centreCode: card.centreCode,
      shift: card.shift,
      seatNo: card.seatNo,
    });
  });

  /** Departments pull their current list (the push webhooks are the other half). */
  app.get('/departments/:code/selections', async (req, res) => {
    const who = requireRole(req, 'department', 'controller');
    if (who.role === 'department' && who.departmentCode !== req.params.code) throw new HttpError(403, 'Not your department', 'forbidden');
    const visible = visibility.visible(rt.clock);
    if (visible.length === 0) {
      res.json({ revisionNo: null, selected: [] });
      return;
    }
    const latest = visible[visible.length - 1];
    const list = await rt.db
      .select({ rollNo: results.rollNo, rank: results.rank })
      .from(results)
      .where(and(eq(results.revisionNo, latest.revisionNo), eq(results.selectedFor, req.params.code)))
      .orderBy(results.rank);
    res.json({ revisionNo: latest.revisionNo, reason: latest.reason, selected: list });
  });

  app.get('/status', async (_req, res) => {
    const list = await rt.db.select().from(revisions).orderBy(desc(revisions.revisionNo));
    res.json({ now: rt.clock.now().toISOString(), visible: visibility.visible(rt.clock).map((r) => r.revisionNo), revisions: list.map((r) => ({ revisionNo: r.revisionNo, status: r.status, publishAt: r.publishAt, entryCount: r.entryCount })) });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await resetTables(rt, ['people', 'admit_status', 'card_validity', 'revisions', 'results']);
    const keys = await rt.redis.keys('ph:result:*');
    const more = await rt.redis.keys('ph:person:*');
    for (let i = 0; i < [...keys, ...more].length; i += 500) await rt.redis.del(...[...keys, ...more].slice(i, i + 500));
    res.json({ ok: true });
  });

}
