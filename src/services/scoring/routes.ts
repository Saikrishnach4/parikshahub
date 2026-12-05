import { and, desc, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { Events } from '../../contracts/events';
import { Queues } from '../../contracts/topology';
import { config, env } from '../../lib/config';
import { resetTables } from '../../lib/consumers';
import { rows } from '../../lib/db';
import { HttpError } from '../../lib/errors';
import { requireRole, requireSelfOrStaff } from '../../lib/http';
import { enqueueJobs, publishEvent, publishEvents } from '../../lib/outbox';
import type { Runtime } from '../../lib/runtime';
import { OBJECTION_FEE_PAISE } from '../../contracts/fees';
import { latestKey, publishKey, validateItems } from './keys';
import { scoreSheet } from './marking';
import { readiness, rebuildRevision } from './pipeline';
import { answerKeys, meritEntries, normalisationVersions, objections, posts, resultRevisions, sheets } from './schema';

export const QUESTIONS = () => Number(env('QUESTIONS_PER_SHIFT', '150'));
export const CHAOS_KEY = 'ph:chaos:scoring';

const keyItems = z.array(z.object({ q: z.number().int().positive(), correct: z.array(z.enum(['A', 'B', 'C', 'D'])), dropped: z.boolean().default(false) }));

export function registerRoutes(app: Express, rt: Runtime): void {
  /** Publish a provisional or final key version. Re-scoring of the shift starts in the same transaction. */
  app.post('/keys', async (req, res) => {
    const who = requireRole(req, 'expert');
    const body = z
      .object({ shift: z.number().int().min(1).max(3), stage: z.enum(['PROVISIONAL', 'FINAL']), items: keyItems, note: z.string().min(3), objectionDeadline: z.string().optional() })
      .parse(req.body);
    validateItems(body.items, QUESTIONS());
    const result = await publishKey(rt.db, rt.clock, {
      ...body,
      objectionDeadline: body.objectionDeadline ? new Date(body.objectionDeadline) : undefined,
      publishedBy: who.userId,
    });
    res.status(201).json({ keyId: result.key.id, version: result.key.version, runId: result.runId, sheetsToScore: result.sheets });
  });

  app.get('/keys', async (req, res) => {
    requireRole(req, 'expert', 'controller', 'candidate', 'helpdesk');
    res.json(await rt.db.select().from(answerKeys).orderBy(answerKeys.shift, answerKeys.version));
  });

  app.get('/runs', async (req, res) => {
    requireRole(req, 'expert', 'controller');
    const list = await rows(rt.db, sql`
      select r.*, (select count(*)::int from scoring_chunks c where c.run_id = r.id and c.status = 'DONE') as chunks_done,
             (select count(*)::int from scores s where s.key_id = r.key_id) as sheets_scored
      from scoring_runs r order by r.created_at desc limit 20`);
    res.json(list);
  });

  /** The candidate's own response sheet marked against the current key (provisional stage view). */
  app.get('/candidates/:applicantId/response-sheet', async (req, res) => {
    requireSelfOrStaff(req, req.params.applicantId, 'helpdesk', 'controller');
    const [sheet] = await rt.db.select().from(sheets).where(and(eq(sheets.applicantId, req.params.applicantId), eq(sheets.withdrawn, false)));
    if (!sheet) throw new HttpError(404, 'No scored sheet yet', 'not_found');
    const key = await latestKey(rt.db, sheet.shift);
    if (!key) throw new HttpError(404, 'No answer key published yet', 'not_found');
    const marked = scoreSheet(sheet.answers, key.items);
    res.json({ shift: sheet.shift, keyVersion: key.version, keyStage: key.stage, raw: marked.raw, summary: { ...marked, questions: undefined }, questions: marked.questions.map((q) => ({ ...q, yourAnswer: sheet.answers[q.q - 1]?.marked ?? [], key: key.items[q.q - 1] })) });
  });

  /** File an objection against the current provisional key. Pay for it through payments. */
  app.post('/objections', async (req, res) => {
    const who = requireRole(req, 'candidate');
    const body = z.object({ question: z.number().int().positive(), claim: z.string().min(3).max(500), proposed: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1) }).parse(req.body);
    const [sheet] = await rt.db.select().from(sheets).where(and(eq(sheets.applicantId, who.applicantId!), eq(sheets.withdrawn, false)));
    if (!sheet) throw new HttpError(409, 'Only candidates with a scored sheet can object', 'no_sheet');
    const key = await latestKey(rt.db, sheet.shift);
    if (!key || key.stage !== 'PROVISIONAL') throw new HttpError(409, 'Objections are only open against a provisional key', 'window_closed');
    if (key.objectionDeadline && rt.clock.now() > key.objectionDeadline) throw new HttpError(409, 'The objection window has closed', 'window_closed');
    const objection = await rt.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(objections)
        .values({ applicantId: who.applicantId!, shift: sheet.shift, question: body.question, keyId: key.id, claim: body.claim, proposed: body.proposed, status: 'FILED', filedAt: rt.clock.now() })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) {
        const [existing] = await tx.select().from(objections).where(and(eq(objections.applicantId, who.applicantId!), eq(objections.keyId, key.id), eq(objections.question, body.question)));
        return existing;
      }
      await publishEvent(tx, {
        type: Events.ObjectionFiled,
        payload: { objectionId: inserted[0].id, applicantId: who.applicantId!, shift: sheet.shift, question: body.question, amountPaise: OBJECTION_FEE_PAISE },
      });
      return inserted[0];
    });
    res.status(201).json(objection);
  });

  app.get('/objections', async (req, res) => {
    const who = requireRole(req, 'candidate', 'expert', 'controller');
    const where = who.role === 'candidate' ? eq(objections.applicantId, who.applicantId!) : req.query.status ? eq(objections.status, String(req.query.status) as 'PAID') : undefined;
    res.json(await rt.db.select().from(objections).where(where).orderBy(objections.filedAt).limit(Number(req.query.limit ?? 200)));
  });

  app.get('/objections/summary', async (req, res) => {
    requireRole(req, 'expert', 'controller');
    res.json(await rows(rt.db, sql`select shift, question, status, refunded, count(*)::int as n from objections group by 1, 2, 3, 4 order by 1, 2, 3`));
  });

  /** Decide all paid objections on one question at once (experts review per question, not per person). */
  app.post('/objections/decide', async (req, res) => {
    const who = requireRole(req, 'expert');
    const body = z.object({ shift: z.number().int(), question: z.number().int(), upheld: z.boolean() }).parse(req.body);
    const decided = await rt.db.transaction(async (tx) => {
      const list = await tx
        .update(objections)
        .set({ status: body.upheld ? 'UPHELD' : 'REJECTED', decidedAt: rt.clock.now(), decidedBy: who.userId })
        .where(and(eq(objections.shift, body.shift), eq(objections.question, body.question), eq(objections.status, 'PAID')))
        .returning();
      await publishEvents(tx, list.map((o) => ({ type: Events.ObjectionDecided, payload: { objectionId: o.id, applicantId: o.applicantId, upheld: body.upheld } })));
      return list.length;
    });
    res.json({ decided });
  });

  app.post('/posts', async (req, res) => {
    requireRole(req, 'controller');
    const list = z.array(z.object({ departmentCode: z.string(), posts: z.number().int().min(0) })).parse(req.body.posts);
    for (const p of list) {
      await rt.db.insert(posts).values(p).onConflictDoUpdate({ target: posts.departmentCode, set: { posts: p.posts } });
    }
    res.json({ ok: true });
  });

  app.get('/readiness', async (req, res) => {
    requireRole(req, 'controller', 'expert');
    const [latestNorm] = await rt.db.select().from(normalisationVersions).orderBy(desc(normalisationVersions.version)).limit(1);
    res.json({ ...(await readiness(rt.db)), latestNormalisation: latestNorm ? { id: latestNorm.id, version: latestNorm.version, reason: latestNorm.reason, params: latestNorm.params, keyIds: latestNorm.keyIds } : null });
  });

  app.get('/normalisations', async (req, res) => {
    requireRole(req, 'controller', 'expert');
    res.json(await rt.db.select().from(normalisationVersions).orderBy(normalisationVersions.version));
  });

  /** Ask for a fresh normalisation version. `fault` is for scenario 14 and needs ALLOW_FAULTS=true. */
  app.post('/normalisations', async (req, res) => {
    requireRole(req, 'controller');
    const body = z.object({ reason: z.string().min(3), fault: z.object({ shift: z.number().int(), meanOffset: z.number() }).optional() }).parse(req.body);
    if (body.fault && env('ALLOW_FAULTS', 'false') !== 'true') throw new HttpError(403, 'Fault injection is disabled', 'forbidden');
    await rt.db.transaction(async (tx) => {
      await enqueueJobs(tx, [{ queue: Queues.scoringPipeline, type: 'pipeline.normalise', priority: 5, payload: { reason: `manual: ${body.reason}`, fault: body.fault } }]);
    });
    res.status(202).json({ queued: true });
  });

  /**
   * Stage a result revision for an announced minute. Refused unless every sheet
   * is scored against the final key (invariant 6). Built in the background.
   */
  app.post('/revisions', async (req, res) => {
    const who = requireRole(req, 'controller');
    const body = z.object({ publishAt: z.string(), reason: z.string().min(3), normalisationVersion: z.number().int().optional() }).parse(req.body);
    const publishAt = new Date(body.publishAt);
    if (!(publishAt.getTime() > rt.clock.now().getTime())) throw new HttpError(400, 'publishAt must be in the future', 'bad_time');
    const ready = await readiness(rt.db);
    if (!ready.ready) throw new HttpError(409, `Not ready to publish: ${ready.blockers.join('; ')}`, 'not_ready');
    const revision = await rt.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(4444)`);
      const [norm] = body.normalisationVersion
        ? await tx.select().from(normalisationVersions).where(eq(normalisationVersions.version, body.normalisationVersion))
        : await tx.select().from(normalisationVersions).orderBy(desc(normalisationVersions.version)).limit(1);
      if (!norm) throw new HttpError(409, 'No normalisation version yet', 'not_ready');
      const sameKeys = Object.entries(ready.finalKeyIds).every(([shift, keyId]) => norm.keyIds[shift] === keyId);
      if (!sameKeys) throw new HttpError(409, 'Normalisation is older than the final keys; wait for it to be recomputed', 'not_ready');
      const provisional: Record<string, string> = {};
      for (const shift of [1, 2, 3]) {
        const key = await latestKey(tx, shift, 'PROVISIONAL');
        if (key) provisional[String(shift)] = key.id;
      }
      const postsSnapshot = Object.fromEntries((await tx.select().from(posts)).map((p) => [p.departmentCode, p.posts]));
      const [last] = await tx.select().from(resultRevisions).orderBy(desc(resultRevisions.revisionNo)).limit(1);
      const [created] = await tx
        .insert(resultRevisions)
        .values({
          revisionNo: (last?.revisionNo ?? 0) + 1,
          normalisationId: norm.id,
          reason: body.reason,
          publishAt,
          status: 'BUILDING',
          postsSnapshot,
          provisionalKeyIds: provisional,
          createdBy: who.userId,
          createdAt: rt.clock.now(),
        })
        .returning();
      await enqueueJobs(tx, [{ queue: Queues.scoringPipeline, type: 'pipeline.build-revision', priority: 9, payload: { revisionId: created.id } }]);
      return created;
    });
    res.status(202).json(revision);
  });

  app.get('/revisions', async (req, res) => {
    requireRole(req, 'controller', 'expert');
    res.json(await rt.db.select().from(resultRevisions).orderBy(resultRevisions.revisionNo));
  });

  app.get('/revisions/:no/merit', async (req, res) => {
    requireRole(req, 'controller');
    const [rev] = await rt.db.select().from(resultRevisions).where(eq(resultRevisions.revisionNo, Number(req.params.no)));
    if (!rev) throw new HttpError(404, 'No such revision', 'not_found');
    const list = await rt.db.select().from(meritEntries).where(eq(meritEntries.revisionId, rev.id)).orderBy(meritEntries.rank).limit(Number(req.query.limit ?? 100));
    const [count] = await rows<{ n: number }>(rt.db, sql`select count(*)::int as n from merit_entries where revision_id = ${rev.id}`);
    res.json({ revision: rev, total: count.n, entries: list.map((e) => e.entry) });
  });

  /** Scenario 18: the merit list is deleted... */
  app.delete('/revisions/:no/merit', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Deleting merit lists is disabled', 'forbidden');
    const [rev] = await rt.db.select().from(resultRevisions).where(eq(resultRevisions.revisionNo, Number(req.params.no)));
    if (!rev) throw new HttpError(404, 'No such revision', 'not_found');
    const deleted = await rt.db.delete(meritEntries).where(eq(meritEntries.revisionId, rev.id)).returning({ a: meritEntries.applicantId });
    res.json({ deleted: deleted.length });
  });

  /** ...and rebuilt from the system's own history, matching the published snapshot exactly. */
  app.post('/revisions/:no/rebuild', async (req, res) => {
    requireRole(req, 'controller');
    res.json(await rebuildRevision(rt.db, Number(req.params.no)));
  });

  /** Invariant 4/5 checks for the runner. */
  app.get('/admin/check', async (req, res) => {
    requireRole(req, 'controller');
    const duplicateApplicants = await rows(rt.db, sql`select applicant_id, count(*)::int as n from sheets where not withdrawn group by applicant_id having count(*) > 1`);
    const untraceable = await rows<{ n: number }>(rt.db, sql`
      select count(*)::int as n from merit_entries m
      where (m.entry->'trace'->>'sheetId') is null or (m.entry->'trace'->>'keyId') is null or (m.entry->'trace'->>'normalisationId') is null`);
    const [sheetCount] = await rows<{ n: number }>(rt.db, sql`select count(*)::int as n from sheets where not withdrawn`);
    // The primary key (sheet, key) already forbids this; the runner checks it anyway.
    const [duplicateScores] = await rows<{ n: number }>(rt.db, sql`
      select count(*)::int as n from (select sheet_id, key_id from scores group by 1, 2 having count(*) > 1) d`);
    const sheetReadVersions = {
      v1: Number((await rt.redis.get('ph:stats:sheet-read:v1')) ?? 0),
      v2: Number((await rt.redis.get('ph:stats:sheet-read:v2')) ?? 0),
    };
    res.json({ sheets: sheetCount.n, duplicateApplicants, duplicateScores: duplicateScores.n, meritEntriesWithoutTrace: untraceable[0].n, sheetReadVersions });
  });

  app.post('/admin/chaos', async (req, res) => {
    requireRole(req, 'controller');
    const body = z.object({ crashAfterChunks: z.number().int().min(0) }).parse(req.body);
    await rt.redis.set(CHAOS_KEY, String(body.crashAfterChunks));
    res.json({ ok: true });
  });

  app.get('/admin/chaos', async (req, res) => {
    requireRole(req, 'controller');
    res.json({ crashes: Number((await rt.redis.get(`${CHAOS_KEY}:crashes`)) ?? 0) });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await rt.redis.del(CHAOS_KEY, `${CHAOS_KEY}:crashes`, 'ph:stats:sheet-read:v1', 'ph:stats:sheet-read:v2');
    await resetTables(rt, ['candidates', 'sheets', 'shift_closures', 'answer_keys', 'scores', 'scoring_runs', 'scoring_chunks', 'objections', 'posts', 'normalisation_versions', 'normalised_marks', 'result_revisions', 'merit_entries']);
    res.json({ ok: true });
  });
}
