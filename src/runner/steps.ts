// Building blocks for scenarios. Each step drives the running system only
// through its documented HTTP interfaces (plus the simulators' fault switches).
import { AllQueues } from '../contracts/topology';
import { Broker, RETRY_DELAYS_MS } from '../lib/broker';
import { env } from '../lib/config';
import type { ApplicantSpec } from '../seed/generate';
import { uploadBatch, type HubFaults, type PaperSheet } from '../simulators/hub-client';
import { ApiError, Platform, sims } from './client';
import { buildWorld, paperSheet, revisedKey, type World } from './world';

export const DEMO_PASSWORD = () => env('DEMO_PASSWORD', 'demo1234');

export interface Ctx {
  platform: Platform;
  sims: ReturnType<typeof sims>;
  world: World;
  controller: string;
  expert: string;
  reviewer: string;
  log: (message: string) => void;
}

export async function createCtx(seed: number, size: number, log: (m: string) => void = console.log): Promise<Ctx> {
  const platform = new Platform();
  const questions = Number(env('QUESTIONS_PER_SHIFT', '150'));
  return {
    platform,
    sims: sims(),
    world: buildWorld(seed, size, questions),
    controller: await platform.login('controller', DEMO_PASSWORD()),
    expert: await platform.login('expert', DEMO_PASSWORD()),
    reviewer: await platform.login('reviewer', DEMO_PASSWORD()),
    log,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Polls `check` until it returns a truthy value, or fails with `what` after the timeout.
 * One last check always runs after the deadline: if the whole machine stalled (the
 * deadline passed while a check was stuck), we judge the system by its state now,
 * not by a check that was frozen along with everything else.
 */
export async function waitFor<T>(what: string, check: () => Promise<T | undefined | false | null>, timeoutMs = 120_000, everyMs = 500): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  let deadlinePassed = false;
  while (!deadlinePassed) {
    deadlinePassed = Date.now() - started >= timeoutMs;
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (!deadlinePassed) await sleep(everyMs);
  }
  throw new Error(`Timed out waiting for ${what}${lastError ? ` (last error: ${String(lastError)})` : ''}`);
}

/** Runs `fn` over items with at most `limit` in flight. */
export async function parallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(lanes);
}

const services = ['registration', 'payments', 'exam', 'scanning', 'scoring', 'lookup', 'notifications'];

/** Empties every queue, every service's tables, every simulator and the clock offset. */
export async function resetAll(ctx: Ctx): Promise<void> {
  const broker = await Broker.connect(env('RABBIT_URL', 'amqp://ph:ph@localhost:5672'));
  const purge = async () => {
    for (const q of AllQueues) {
      await broker.assertQueue(q);
      for (const suffix of ['', ...RETRY_DELAYS_MS.map((_, i) => `.retry.${i + 1}`), '.dlq', '.parked']) await broker.purge(q + suffix);
    }
  };
  await purge();
  for (const s of services) await ctx.platform.call('POST', `/api/${s}/admin/reset`, {}, ctx.controller);
  for (const sim of Object.values(ctx.sims)) await sim.reset();
  await purge();
  await broker.close();
  await ctx.platform.call('POST', '/api/admin/clock', { reset: true }, ctx.controller);
  ctx.platform.forget();
  ctx.controller = await ctx.platform.login('controller', DEMO_PASSWORD());
  ctx.expert = await ctx.platform.login('expert', DEMO_PASSWORD());
  ctx.reviewer = await ctx.platform.login('reviewer', DEMO_PASSWORD());
  await ctx.sims.gateway.faults({ seed: ctx.world.seed });
  await ctx.sims.sms.faults({ seed: ctx.world.seed });
  await ctx.sims.whatsapp.faults({ seed: ctx.world.seed });
}

export async function setupBoard(ctx: Ctx): Promise<void> {
  const { world } = ctx;
  await ctx.platform.call('POST', '/api/exam/centres/import', { centres: world.centres }, ctx.controller);
  await ctx.platform.call('POST', '/api/scoring/posts', { posts: Object.entries(world.posts).map(([departmentCode, posts]) => ({ departmentCode, posts })) }, ctx.controller);
  const deptSim = env('SIM_DEPARTMENT_URL', 'http://localhost:4004');
  await ctx.platform.call('POST', '/api/notifications/departments', { departments: Object.keys(world.posts).map((code) => ({ code, webhookUrl: `${deptSim}/hooks/${code}` })) }, ctx.controller);
}

export async function registerApplicants(ctx: Ctx, list: ApplicantSpec[] = ctx.world.applicants): Promise<void> {
  for (let i = 0; i < list.length; i += 1000) {
    await ctx.platform.call('POST', '/api/registration/admin/applicants/import', { applicants: list.slice(i, i + 1000) }, ctx.controller);
  }
  ctx.log(`registered ${list.length} applicants`);
}

export async function candidateToken(ctx: Ctx, a: ApplicantSpec): Promise<string> {
  return ctx.platform.login(a.rollNo, a.dob);
}

/** Pays (or claims the waiver for) one applicant's fee through the gateway simulator. */
export async function payFee(ctx: Ctx, a: ApplicantSpec): Promise<{ status: string; attemptId?: string }> {
  const token = await candidateToken(ctx, a);
  const started = await waitFor(`payments to know ${a.applicantId}`, async () => {
    const r = await ctx.platform.try('POST', `/api/payments/exam-fee/${a.applicantId}/pay`, {}, token);
    if (r.status === 404) return undefined;
    if (r.status >= 300) throw new ApiError(r.status, r.body, 'pay');
    return r.body as { status: string; attemptId?: string; checkoutUrl?: string };
  }, 60_000, 300);
  if (started.status === 'PENDING' && started.checkoutUrl) {
    const paymentId = started.checkoutUrl.split('/').pop()!;
    await ctx.sims.gateway.call('POST', `/payments/${paymentId}/complete`, { outcome: 'success' });
  }
  return started;
}

export async function settleAllFees(ctx: Ctx, list: ApplicantSpec[] = ctx.world.applicants): Promise<void> {
  await parallel(list, 16, async (a) => {
    await payFee(ctx, a);
  });
  await waitFor('exam to see every fee settled', async () => {
    const s = await ctx.platform.call<{ fee_settled: number }>('GET', '/api/exam/candidates/summary', undefined, ctx.controller);
    return s.fee_settled >= list.length;
  }, 180_000);
  ctx.log(`fees settled for ${list.length}`);
}

export async function runAllocation(ctx: Ctx, dryRun = false): Promise<any> {
  const run = await ctx.platform.call('POST', '/api/exam/allocation/runs', { dryRun }, ctx.controller);
  return waitFor('allocation run to finish', async () => {
    const r = await ctx.platform.call('GET', `/api/exam/allocation/runs/${run.id}`, undefined, ctx.controller);
    if (r.status === 'FAILED') throw new Error(`allocation failed: ${r.error}`);
    return ['COMMITTED', 'DRY_RUN_DONE'].includes(r.status) ? r : undefined;
  }, 600_000, 1000);
}

export async function allocationCheck(ctx: Ctx): Promise<any> {
  return ctx.platform.call('GET', '/api/exam/allocation/check', undefined, ctx.controller);
}

export async function admitProgress(ctx: Ctx): Promise<{ counts: Array<{ status: string; n: number }>; duplicateValidCards: number; seatedWithoutCard: number; cardsNotMatchingSeat: number }> {
  return ctx.platform.call('GET', '/api/exam/admit-cards/progress', undefined, ctx.controller);
}

export function count(progress: { counts: Array<{ status: string; n: number }> }, status: string): number {
  return progress.counts.find((c) => c.status === status)?.n ?? 0;
}

export async function waitAdmitCardsDone(ctx: Ctx, timeoutMs = 600_000): Promise<void> {
  await waitFor('every admit card to be READY', async () => {
    const p = await admitProgress(ctx);
    return count(p, 'PENDING') === 0 && p.seatedWithoutCard === 0;
  }, timeoutMs, 1000);
}

export async function allSeats(ctx: Ctx): Promise<Array<{ applicantId: string; rollNo: string; centreId: string; centreCode: string; shift: number; seatNo: number }>> {
  const out = [];
  let after = '';
  for (;;) {
    const page = await ctx.platform.call<any[]>('GET', `/api/exam/seats?after=${after}&limit=5000`, undefined, ctx.controller);
    out.push(...page);
    if (page.length < 5000) return out;
    after = page[page.length - 1].applicantId;
  }
}

export function hubFor(centreCode: string): string {
  return `H${String((Number(centreCode.slice(1)) % 30) + 1).padStart(2, '0')}`;
}

export interface ExamDayOptions {
  absent?: Set<string>; // roll numbers marked absent
  attendanceFirst?: boolean;
  /** Centres whose attendance does not arrive at all during the exam day (they were offline). */
  offlineCentres?: Set<string>;
  faultsFor?: (batchId: string, sheets: PaperSheet[]) => HubFaults;
}

/** The exam happens: centres send attendance, hubs upload every present candidate's sheet. */
export async function examDay(ctx: Ctx, opts: ExamDayOptions = {}): Promise<{ sheets: PaperSheet[]; batches: Map<string, PaperSheet[]> }> {
  const seats = await allSeats(ctx);
  const byRoll = new Map(ctx.world.applicants.map((a) => [a.rollNo, a]));
  const absent = opts.absent ?? new Set<string>();
  const now = new Date(Date.now() - 3600_000).toISOString();
  const byCentre = new Map<string, typeof seats>();
  for (const s of seats) byCentre.set(s.centreCode, [...(byCentre.get(s.centreCode) ?? []), s]);

  const sendAttendance = async () => {
    for (const [centreCode, list] of byCentre) {
      if (opts.offlineCentres?.has(centreCode)) continue;
      const hubToken = await ctx.platform.login(`hub-${hubFor(centreCode)}`, DEMO_PASSWORD());
      await ctx.platform.call('POST', '/api/scanning/attendance', {
        centreCode,
        records: list.map((s) => ({ rollNo: s.rollNo, shift: s.shift, status: absent.has(s.rollNo) ? 'ABSENT' : 'PRESENT', recordedAt: now })),
      }, hubToken);
    }
  };
  if (opts.attendanceFirst !== false) await sendAttendance();

  const sheets: PaperSheet[] = [];
  const batches = new Map<string, PaperSheet[]>();
  for (const [centreCode, list] of byCentre) {
    const present = list.filter((s) => !absent.has(s.rollNo));
    for (let i = 0; i < present.length; i += 200) {
      const batchId = `${centreCode}-B${i / 200 + 1}`;
      const batch = present.slice(i, i + 200).map((s) => paperSheet(ctx.world, byRoll.get(s.rollNo)!, s.shift));
      batches.set(batchId, batch);
      sheets.push(...batch);
    }
  }
  await parallel([...batches.entries()], 6, async ([batchId, batch]) => {
    const hubToken = await ctx.platform.login(`hub-${hubFor(batchId.split('-')[0])}`, DEMO_PASSWORD());
    await uploadBatch(ctx.platform, hubToken, batchId, batch, ctx.world.questions, opts.faultsFor?.(batchId, batch) ?? {});
  });
  if (opts.attendanceFirst === false) await sendAttendance();
  ctx.log(`exam day: ${sheets.length} sheets uploaded in ${batches.size} batches, ${absent.size} absent`);
  return { sheets, batches };
}

export async function scanCheck(ctx: Ctx): Promise<any> {
  return ctx.platform.call('GET', '/api/scanning/admin/check', undefined, ctx.controller);
}

export async function waitIngested(ctx: Ctx, expectedSheets: number): Promise<any> {
  return waitFor('all sheets to be read', async () => {
    const c = await scanCheck(ctx);
    const uploaded = c.states.filter((s: any) => s.read_state === 'UPLOADED').reduce((n: number, s: any) => n + s.n, 0);
    return c.sheets >= expectedSheets && uploaded === 0 ? c : undefined;
  }, 600_000, 1000);
}

export async function closeShifts(ctx: Ctx, force = false): Promise<void> {
  for (const shift of [1, 2, 3]) {
    await waitFor(`shift ${shift} to close`, async () => {
      const r = await ctx.platform.try('POST', `/api/scanning/shifts/${shift}/close`, { force }, ctx.controller);
      if (r.status === 409) return undefined;
      if (r.status >= 300) throw new ApiError(r.status, r.body, 'close');
      return r.body;
    }, 120_000, 1000);
  }
}

export async function publishKeys(ctx: Ctx, stage: 'PROVISIONAL' | 'FINAL', keyFor: (shift: number) => any[], note: string, objectionDeadline?: string): Promise<void> {
  for (const shift of [1, 2, 3]) {
    await ctx.platform.call('POST', '/api/scoring/keys', { shift, stage, items: keyFor(shift), note, objectionDeadline }, ctx.expert);
  }
}

export async function readiness(ctx: Ctx): Promise<any> {
  return ctx.platform.call('GET', '/api/scoring/readiness', undefined, ctx.controller);
}

/** Waits until all sheets are scored against the final keys and normalisation matches them. */
export async function waitReadyToPublish(ctx: Ctx, timeoutMs = 600_000): Promise<any> {
  return waitFor('scoring to be ready to publish', async () => {
    const r = await readiness(ctx);
    if (!r.ready || !r.latestNormalisation) return undefined;
    const same = Object.entries(r.finalKeyIds).every(([shift, id]) => r.latestNormalisation.keyIds[shift] === id);
    return same ? r : undefined;
  }, timeoutMs, 1000);
}

export async function clockNow(ctx: Ctx): Promise<Date> {
  const c = await ctx.platform.call<{ now: string }>('GET', '/api/admin/clock');
  return new Date(c.now);
}

export async function advanceClock(ctx: Ctx, ms: number): Promise<Date> {
  const c = await ctx.platform.call<{ now: string }>('POST', '/api/admin/clock', { advanceMs: ms }, ctx.controller);
  await sleep(500); // every service refreshes its clock every 200 ms
  return new Date(c.now);
}

export async function stageRevision(ctx: Ctx, reason: string, leadMs = 10 * 60_000): Promise<{ revisionNo: number; publishAt: Date }> {
  const publishAt = new Date((await clockNow(ctx)).getTime() + leadMs);
  const rev = await ctx.platform.call('POST', '/api/scoring/revisions', { publishAt: publishAt.toISOString(), reason }, ctx.controller);
  await waitFor(`revision ${rev.revisionNo} to be staged`, async () => {
    const list = await ctx.platform.call<any[]>('GET', '/api/scoring/revisions', undefined, ctx.controller);
    const mine = list.find((r) => r.revisionNo === rev.revisionNo);
    if (mine?.status === 'FAILED') throw new Error(`revision failed: ${mine.error}`);
    return mine?.status === 'STAGED';
  }, 600_000, 1000);
  await waitFor(`lookup to load revision ${rev.revisionNo}`, async () => {
    const s = await ctx.platform.call<any>('GET', '/api/lookup/status');
    return s.revisions.some((r: any) => r.revisionNo === rev.revisionNo && r.status === 'LOADED');
  }, 600_000, 1000);
  return { revisionNo: rev.revisionNo, publishAt };
}

export async function lookupResult(ctx: Ctx, a: ApplicantSpec): Promise<{ status: number; body: any }> {
  return ctx.platform.try('GET', `/api/lookup/results/${a.rollNo}?dob=${a.dob}`);
}

/**
 * The standard path to "exam written and scanned": register, pay, allocate,
 * attend, upload, read, close shifts. Scenarios add their faults around it.
 */
export async function throughExamDay(ctx: Ctx, opts: ExamDayOptions & { admitCards?: boolean } = {}) {
  await resetAll(ctx);
  await setupBoard(ctx);
  await registerApplicants(ctx);
  await settleAllFees(ctx);
  await runAllocation(ctx);
  if (opts.admitCards) {
    await ctx.platform.call('POST', '/api/exam/admit-cards/generate', {}, ctx.controller);
    await waitAdmitCardsDone(ctx);
  }
  const day = await examDay(ctx, opts);
  await waitIngested(ctx, day.sheets.length);
  return day;
}

/** From scanned sheets to a published first result (provisional key, then final key). */
export async function throughFirstResult(ctx: Ctx, finalKey: (shift: number) => any[] = (s) => revisedKey(ctx.world, s)) {
  await closeShifts(ctx);
  await publishKeys(ctx, 'PROVISIONAL', (s) => ctx.world.provisionalKeys[s], 'provisional key');
  await publishKeys(ctx, 'FINAL', finalKey, 'final key after objections');
  await waitReadyToPublish(ctx);
  const staged = await stageRevision(ctx, 'First publication');
  await advanceClock(ctx, staged.publishAt.getTime() - (await clockNow(ctx)).getTime() + 1000);
  return staged;
}

export { buildWorld, revisedKey };

export async function notificationCheck(ctx: Ctx, ref: string): Promise<{ candidates: number; delivered_somewhere: number; byStatus: Array<{ channel: string; status: string; n: number }> }> {
  return ctx.platform.call('GET', `/api/notifications/admin/check?ref=${encodeURIComponent(ref)}`, undefined, ctx.controller);
}

/**
 * Waits until every candidate with a notification for `ref` has a delivery receipt.
 * Once no SMS is still waiting to be sent, it moves the shared clock past the
 * fallback window so unconfirmed SMS are followed up on WhatsApp.
 */
export async function waitEveryoneNotified(ctx: Ctx, ref: string, expected: number, timeoutMs = 900_000) {
  return waitFor(`everyone to be notified for ${ref}`, async () => {
    const c = await notificationCheck(ctx, ref);
    if (c.candidates >= expected && c.delivered_somewhere >= expected) return c;
    const waiting = c.byStatus.filter((s) => ['SCHEDULED', 'QUEUED'].includes(s.status)).reduce((n, s) => n + s.n, 0);
    if (c.candidates >= expected && waiting === 0) await advanceClock(ctx, 11 * 60_000);
    return undefined;
  }, timeoutMs, 3000);
}

export async function cardHistory(ctx: Ctx, applicantId: string): Promise<Array<{ id: string; version: number; status: string; centreId: string; shift: number; seatNo: number }>> {
  return ctx.platform.call('GET', `/api/exam/admit-cards/history/${applicantId}`, undefined, ctx.controller);
}

/** Through allocation and a complete bulk admit card run. */
export async function throughAdmitCards(ctx: Ctx) {
  await resetAll(ctx);
  await setupBoard(ctx);
  await registerApplicants(ctx);
  await settleAllFees(ctx);
  const run = await runAllocation(ctx);
  await ctx.platform.call('POST', '/api/exam/admit-cards/generate', {}, ctx.controller);
  await waitAdmitCardsDone(ctx);
  return run;
}
