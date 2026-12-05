// The ten invariants from the brief, each checked against the running system.
// A check returns PASS, FAIL (with the evidence) or SKIP when the scenario
// never reached the stage it is about.
import { EXAM_FEE_PAISE } from '../contracts/fees';
import type { Ctx } from './steps';

export type Verdict = 'PASS' | 'FAIL' | 'SKIP';

export interface InvariantResult {
  id: number;
  name: string;
  verdict: Verdict;
  detail: string;
}

export interface CheckOptions {
  /** Objections whose fee must have been refunded (upheld) and kept (rejected), by objection ID. */
  upheldObjections?: string[];
  rejectedObjections?: string[];
  /** Notification refs that must have reached every candidate. */
  notificationRefs?: string[];
  /** Admit card IDs that were replaced and must now verify as invalid. */
  supersededCards?: string[];
}

function result(id: number, name: string, problems: string[], skip = false, ok = 'ok'): InvariantResult {
  if (skip) return { id, name, verdict: 'SKIP', detail: 'stage not reached in this scenario' };
  return { id, name, verdict: problems.length === 0 ? 'PASS' : 'FAIL', detail: problems.length === 0 ? ok : problems.slice(0, 5).join('; ') };
}

/** 1. Money: each paid fee is captured exactly once net; upheld objections refunded once; rejected kept. */
export async function checkMoney(ctx: Ctx, opts: CheckOptions): Promise<InvariantResult> {
  const ledger = await ctx.sims.gateway.call<{ payments: any[]; refunds: any[] }>('GET', '/ledger');
  const map = await ctx.platform.call<{ attempts: any[]; waived: any[] }>('GET', '/api/payments/admin/attempts', undefined, ctx.controller);
  const attemptToOrder = new Map(map.attempts.map((a) => [a.attempt_id, a]));
  const refundedByPayment = new Map<string, number>();
  for (const r of ledger.refunds) refundedByPayment.set(r.paymentId, (refundedByPayment.get(r.paymentId) ?? 0) + r.amountPaise);

  const net = new Map<string, number>(); // "<purpose>:<reference>" -> paise kept by the board
  for (const p of ledger.payments) {
    const order = attemptToOrder.get(p.merchantRef);
    if (!order) continue;
    const key = `${order.purpose}:${order.reference}`;
    const captured = p.status === 'CAPTURED' ? p.amountPaise : 0;
    net.set(key, (net.get(key) ?? 0) + captured - (refundedByPayment.get(p.paymentId) ?? 0));
  }
  const problems: string[] = [];
  const waived = new Set(map.waived.map((w) => w.reference));
  for (const a of ctx.world.applicants) {
    const kept = net.get(`EXAM_FEE:${a.applicantId}`) ?? 0;
    const expected = waived.has(a.applicantId) || a.feeWaiver ? 0 : EXAM_FEE_PAISE;
    if (kept !== expected && (net.has(`EXAM_FEE:${a.applicantId}`) || expected === 0)) problems.push(`${a.applicantId} exam fee net ${kept}, expected ${expected}`);
  }
  for (const id of opts.upheldObjections ?? []) {
    const kept = net.get(`OBJECTION:${id}`) ?? 0;
    if (kept !== 0) problems.push(`upheld objection ${id} kept ${kept} paise`);
  }
  for (const id of opts.rejectedObjections ?? []) {
    const kept = net.get(`OBJECTION:${id}`) ?? 0;
    if (kept <= 0) problems.push(`rejected objection ${id} kept ${kept} paise`);
  }
  for (const [key, kept] of net) if (kept < 0) problems.push(`${key} refunded more than captured`);
  const refundKeys = ledger.refunds.map((r) => r.idempotencyKey);
  if (new Set(refundKeys).size !== refundKeys.length) problems.push('a refund idempotency key was used twice');
  return result(1, 'Money: one net charge per fee, refunds exactly once', problems, ledger.payments.length === 0 && map.waived.length === 0, `${ledger.payments.length} gateway payments, ${ledger.refunds.length} refunds reconcile`);
}

/** 2 and 3. No slot over capacity; every fee-settled candidate seated once; needs met; deterministic. */
export async function checkAllocation(ctx: Ctx): Promise<InvariantResult[]> {
  const c = await ctx.platform.call<any>('GET', '/api/exam/allocation/check', undefined, ctx.controller);
  const skip = c.seated === 0;
  const p2: string[] = [];
  if (c.overfilled.length) p2.push(`overfilled slots: ${JSON.stringify(c.overfilled)}`);
  if (c.seatedInCancelledCentre > 0) p2.push(`${c.seatedInCancelledCentre} seats in cancelled centres`);
  const p3: string[] = [];
  if (c.accessibilityMisses > 0) p3.push(`${c.accessibilityMisses} ground-floor or scribe needs not met`);
  if (c.scribeOver.length) p3.push(`more scribe candidates than scribe places: ${JSON.stringify(c.scribeOver)}`);
  if (c.unseated > 0) p3.push(`${c.unseated} fee-settled candidates without a seat`);
  // Seats are unique per (centre, shift, seat) and per applicant by database constraint.
  return [
    result(2, 'Allocation never overfills a slot', p2, skip, `${c.seated} seats, no slot over capacity`),
    result(3, 'Every eligible candidate seated exactly once with needs met', p3, skip, `${c.seated} seated, needs met, seat hash ${String(c.seatHash).slice(0, 12)}`),
  ];
}

/** 4. Every sheet in a manifest is stored once; nothing lost; nothing released twice. */
export async function checkSheets(ctx: Ctx): Promise<InvariantResult> {
  const c = await ctx.platform.call<any>('GET', '/api/scanning/admin/check', undefined, ctx.controller);
  const s = await ctx.platform.call<any>('GET', '/api/scoring/admin/check', undefined, ctx.controller);
  const problems: string[] = [];
  if (c.lostSerials.length) problems.push(`lost: ${JSON.stringify(c.lostSerials)}`);
  if (c.doubleReleased.length) problems.push(`released twice: ${JSON.stringify(c.doubleReleased)}`);
  if (c.received_entries > 0 && c.sheets < c.distinct_serials_in_manifests && c.received_entries >= c.distinct_serials_in_manifests) problems.push('manifest serials without a sheet');
  if (s.duplicateApplicants.length) problems.push(`scoring has two sheets for: ${JSON.stringify(s.duplicateApplicants)}`);
  return result(4, 'No sheet lost or counted twice', problems, c.manifest_entries === 0, `${c.sheets} sheets from ${c.manifest_entries} manifest entries, ${c.uploads} uploads (${c.duplicate_uploads} duplicates absorbed)`);
}

/** 5. Every published mark traces back to a sheet, key version and normalisation version. */
export async function checkTrace(ctx: Ctx): Promise<InvariantResult> {
  const s = await ctx.platform.call<any>('GET', '/api/scoring/admin/check', undefined, ctx.controller);
  const revisions = await ctx.platform.call<any[]>('GET', '/api/scoring/revisions', undefined, ctx.controller);
  const problems = s.meritEntriesWithoutTrace > 0 ? [`${s.meritEntriesWithoutTrace} merit entries without a full trace`] : [];
  return result(5, 'Every mark traceable to sheet, key and normalisation', problems, revisions.length === 0);
}

/** 6 and 7. Results only when ready, and every change is a numbered revision with a reason. */
export async function checkRevisions(ctx: Ctx): Promise<InvariantResult[]> {
  const revisions = await ctx.platform.call<any[]>('GET', '/api/scoring/revisions', undefined, ctx.controller);
  const lookup = await ctx.platform.call<any>('GET', '/api/lookup/status');
  const skip = revisions.length === 0;
  const p6: string[] = [];
  const now = new Date(lookup.now).getTime();
  for (const no of lookup.visible as number[]) {
    const r = lookup.revisions.find((x: any) => x.revisionNo === no);
    if (!r || r.status !== 'LOADED') p6.push(`revision ${no} visible before fully loaded`);
    else if (new Date(r.publishAt).getTime() > now) p6.push(`revision ${no} visible before its minute`);
  }
  for (const r of revisions) {
    const keys = Object.values(r.provisionalKeyIds ?? {});
    if (r.status === 'STAGED' && !r.snapshotSha256) p6.push(`revision ${r.revisionNo} staged without a snapshot`);
    if (keys.length === 0 && r.status === 'STAGED') p6.push(`revision ${r.revisionNo} has no provisional key record`);
  }
  const p7: string[] = [];
  revisions.forEach((r, i) => {
    if (r.revisionNo !== i + 1) p7.push(`revision numbers not consecutive at ${r.revisionNo}`);
    if (!r.reason || r.reason.length < 3) p7.push(`revision ${r.revisionNo} has no reason`);
  });
  return [
    result(6, 'Results published only when complete, at the announced minute', p6, skip, `${lookup.visible.length} visible of ${revisions.length} revisions`),
    result(7, 'Every change after publication is a numbered revision with a reason', p7, skip, `${revisions.length} revisions, numbered 1..${revisions.length}, all with reasons`),
  ];
}

/** 8. An old admit card scans as invalid; each candidate has exactly one valid card. */
export async function checkAdmitCards(ctx: Ctx, opts: CheckOptions): Promise<InvariantResult> {
  const p = await ctx.platform.call<any>('GET', '/api/exam/admit-cards/progress', undefined, ctx.controller);
  const total = p.counts.reduce((n: number, c: any) => n + c.n, 0);
  const problems: string[] = [];
  if (p.duplicateValidCards > 0) problems.push(`${p.duplicateValidCards} candidates with two valid cards`);
  if (p.cardsNotMatchingSeat > 0) problems.push(`${p.cardsNotMatchingSeat} valid cards not matching the seat`);
  for (const cardId of opts.supersededCards ?? []) {
    const v = await ctx.platform.try<any>('GET', `/api/lookup/verify/${cardId}`);
    if (v.body.valid !== false) problems.push(`superseded card ${cardId} still verifies as valid`);
  }
  return result(8, 'Only the latest admit card is valid', problems, total === 0, `${total} cards, ${opts.supersededCards?.length ?? 0} superseded cards checked at the gate`);
}

/** 9. Every candidate learns their result, admit card or centre change; nobody twice on one channel. */
export async function checkNotifications(ctx: Ctx, opts: CheckOptions): Promise<InvariantResult> {
  const problems: string[] = [];
  let reached = 0;
  for (const ref of opts.notificationRefs ?? []) {
    const c = await ctx.platform.call<any>('GET', `/api/notifications/admin/check?ref=${encodeURIComponent(ref)}`, undefined, ctx.controller);
    if (c.delivered_somewhere < c.candidates) problems.push(`${ref}: ${c.candidates - c.delivered_somewhere} of ${c.candidates} not reached`);
    reached += c.delivered_somewhere;
    for (const sim of [ctx.sims.sms, ctx.sims.whatsapp]) {
      const d = await sim.call<any>('GET', `/deliveries/${encodeURIComponent(ref)}`);
      if (d.duplicates.length) problems.push(`${ref}: ${d.duplicates.length} phones got it twice on one channel`);
    }
  }
  return result(9, 'Every candidate notified; never twice on one channel', problems, (opts.notificationRefs ?? []).length === 0, `${reached} candidate notifications delivered`);
}

/** 10. One candidate can never see another's data. */
export async function checkPrivacy(ctx: Ctx): Promise<InvariantResult> {
  const [a, b] = ctx.world.applicants;
  if (!a || !b) return result(10, 'No candidate sees another candidate', [], true);
  const problems: string[] = [];
  const tokenA = await ctx.platform.login(a.rollNo, a.dob);
  const probes: Array<[string, string]> = [
    ['GET', `/api/registration/applicants/${b.applicantId}`],
    ['GET', `/api/payments/exam-fee/${b.applicantId}`],
    ['GET', `/api/exam/seats/${b.applicantId}`],
    ['GET', `/api/exam/admit-cards/history/${b.applicantId}`],
    ['GET', `/api/scoring/candidates/${b.applicantId}/response-sheet`],
    ['GET', `/api/notifications/notifications/${b.applicantId}`],
    ['GET', `/api/lookup/admit-cards/${b.rollNo}`],
    ['GET', `/api/lookup/results/${b.rollNo}`],
    ['GET', `/api/lookup/results/${b.rollNo}?dob=1999-01-01`],
  ];
  for (const [method, path] of probes) {
    const r = await ctx.platform.try(method, path, undefined, tokenA);
    if (r.status < 400) problems.push(`${path} answered ${r.status} for another candidate`);
  }
  return result(10, 'No candidate sees another candidate', problems, false, `${probes.length} cross-candidate probes all refused`);
}

export async function checkAll(ctx: Ctx, opts: CheckOptions = {}): Promise<InvariantResult[]> {
  return [
    await checkMoney(ctx, opts),
    ...(await checkAllocation(ctx)),
    await checkSheets(ctx),
    await checkTrace(ctx),
    ...(await checkRevisions(ctx)),
    await checkAdmitCards(ctx, opts),
    await checkNotifications(ctx, opts),
    await checkPrivacy(ctx),
  ];
}
