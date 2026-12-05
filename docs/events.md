# Events and queues

Everything that crosses a service boundary goes through RabbitMQ. There are two kinds of message, and both use the same envelope.

- **Events** say "this happened". They are published to the topic exchange `ph.events`. Each subscribing service has one durable queue, `<service>.events`.
- **Jobs** say "please do this". They are sent straight to a work queue such as `exam.admit-cards`, and only workers read them.

```json
{
  "messageId": "uuid, unique per message; consumers deduplicate on it",
  "type": "scan.sheet-read",
  "version": 2,
  "occurredAt": "2026-12-05T10:00:00.000Z",
  "producer": "scanning",
  "traceId": "uuid carried from the HTTP request that started it all",
  "payload": { }
}
```

The payload types are defined in `src/contracts/events.ts`, and the queues in `src/contracts/topology.ts`.

## Delivery rules (all queues)

| Rule | How |
|---|---|
| State and events never disagree | **Transactional outbox.** A service writes the event in the same database transaction as its state change. The outbox relay publishes it afterwards, with publisher confirms. If the service crashes in between, the event is published when it restarts. |
| At-least-once, processed once | **Inbox.** `processed_messages(consumer, message_id)` is written in the same transaction as the handler's effects, so a repeated message is a no-op. Handlers are also written to be idempotent in their own right (unique keys, conditional updates). |
| Nothing dropped while a consumer is down | Every process declares the **whole** topology at start-up. A queue exists before its first consumer runs, so its messages wait. |
| Retries with back-off | A failure goes to `Q.retry.N`, a TTL queue (1 s, 5 s, 30 s, 2 min, 10 min) that dead-letters back to `Q`. The attempt number travels in the `x-attempt` header. |
| Somewhere for poison messages | After 6 attempts, or on a `PermanentError`, the message goes to `Q.dlq` and an `ops.alert` is raised. |
| Newer shapes | A version the consumer does not know raises `UnsupportedVersionError`. The message goes to `Q.parked`, not the DLQ, and is replayed once the consumer is upgraded. |
| Older shapes | They are upcast on read (`src/contracts/versions.ts`). |
| Priorities | Every queue has `x-max-priority: 9`. Urgent work, such as a reissued admit card or a relocation, is sent at 9 and bulk work at 1–5. |
| Back-pressure | Before sending bulk jobs (priority < 5), the outbox relay checks the target queue's depth. Above the high watermark (20,000) the jobs wait in the outbox, in Postgres, instead of flooding the broker. Urgent jobs always go through. Senders also respect vendor rate limits through a shared Redis counter. A 429 reply means wait and try the same message again. |
| Crash-only | If the broker connection drops, the process exits and is restarted. Unacknowledged messages are redelivered. |
| Ordering | No consumer relies on broker ordering. Each one compares versions instead: attendance by `recordedAt`, admit cards by `version`, results by `revisionNo`, and departments by `revisionNo`. |

## Events

| Type | Version | Producer | Consumers | Meaning |
|---|---|---|---|---|
| `applicant.registered` | 1 | registration | payments, exam, scanning, scoring, lookup, notifications | Profile, preferences, needs and contact details. Each consumer keeps only what it needs. |
| `applicant.photo-updated` | 1 | registration | exam | Supersedes only that candidate's admit card, at priority 9 |
| `payment.fee-settled` | 1 | payments | registration, exam | Exam fee paid or waived (once per applicant) |
| `payment.objection-paid` | 1 | payments | scoring | The objection fee was captured |
| `payment.refund-completed` | 1 | payments | scoring | The gateway confirmed the refund of an upheld objection |
| `exam.allocation-committed` | 1 | exam | (audit) | A full run or relocation committed, with its output hash |
| `exam.admit-cards-queued` | 1 | exam | lookup | Cards queued, with a queue sequence number so the lookup can say "N ahead of you" |
| `exam.admit-cards-issued` | 1 | exam | lookup, notifications | PDF stored. Notifications sends one message per card version. |
| `exam.admit-cards-invalidated` | 1 | exam | lookup | An old version is replaced. Its QR check now says INVALID, which is terminal. |
| `scan.sheet-read` | **1 and 2** | scanning | scoring | v1 carries `responses` (a string such as `"A,,BC,D"`). v2 carries `answers` (an array). Scoring upcasts v1 to v2. |
| `scan.sheet-flagged` | 1 | scanning | scoring | Corrupt, unreadable, absent, duplicate or unknown roll. `withdrawn: true` removes an already released sheet. |
| `scan.shift-closed` | 1 | scanning | scoring | Sheet count plus a hash of the released sheet IDs. Scoring publishes only when it holds exactly this set. |
| `scoring.key-published` | 1 | scoring | (audit) | A new key version (provisional or final) |
| `scoring.objection-filed` | 1 | scoring | payments | Opens a ₹100 order for the objection |
| `scoring.objection-decided` | 1 | scoring | payments | If upheld, payments refunds exactly once |
| `scoring.result-revision-staged` | 1 | scoring | lookup, notifications | Claim check: `snapshotKey` and `snapshotSha256` point to the JSONL snapshot in object storage. Lookup loads and verifies it. Notifications schedules messages for `publishAt`. |
| `scoring.selection-changed` | 1 | scoring | notifications | Per department: who was added or removed in this revision, plus the full list |
| `ops.alert` | 1 | any | notifications | DLQ arrivals, corrupt sheets, unplaceable candidates and similar. Shown on the controller page. |

## Job queues

| Queue | Producer | Worker (compose service) | Message | Notes |
|---|---|---|---|---|
| `exam.allocation` | exam API | allocation-worker | `{runId}` | Full run (one transaction, refused after cards exist) or relocation (priority 9) |
| `exam.admit-cards` | exam API, exam consumer | admit-card-worker | `{cardIds[50]}` | Bulk at priority 1, reissues at 9. A sweeper re-queues cards stuck as PENDING. |
| `scanning.ingest` | scanning API | ingest-worker, ingest-worker-legacy | `{sheetId}` | A corrupt image is flagged and the job ends normally, so it never blocks the queue |
| `scoring.sheets` | scoring | scoring-worker | `{runId, chunkNo}` or `{keyId, sheetIds}` | Chunks of `SCORING_CHUNK_SIZE`. Writes are `ON CONFLICT DO NOTHING`, so a re-run after a crash only fills gaps. |
| `scoring.pipeline` | scoring | pipeline-worker | `pipeline.normalise`, `pipeline.build-revision` | Normalisation runs only when every shift is closed and scored on its final key |
| `notifications.sms` / `notifications.whatsapp` | notifications scheduler | sms-sender, whatsapp-sender | `{ids[50]}` | The vendor `clientMessageId` is our notification ID, so a resend never becomes a second message |
| `payments.refunds` | payments | payments-worker | `{refundId}` | The gateway refund idempotency key is the refund ID. After a timeout the job is retried, and the gateway answers with the same refund. |

To run more copies of a worker: `docker compose up -d --scale admit-card-worker=4` (the same works for any worker). Periodic sweeps take a Postgres advisory lock, so only one copy runs each sweep.

## Long-running process: revised key → result

1. The expert publishes a final key version. A scoring run and its chunks are created in the **same transaction** as the key.
2. Workers score the chunks. The last chunk to finish marks the run DONE (exactly once, with a conditional update) and enqueues `pipeline.normalise`.
3. Normalisation checks readiness: every shift closed, the closure manifest matched, and every sheet scored on the latest final key. It then writes a new normalisation version keyed by an input hash.
4. The controller stages a revision for a future minute. The pipeline worker builds the merit list, writes the snapshot to object storage, and emits `scoring.result-revision-staged` and `scoring.selection-changed`.
5. Lookup loads the snapshot, verifies its sha256, and marks it LOADED. At `publishAt` on the shared clock it becomes visible on every replica at once.

If a step fails, its job is retried with back-off and then goes to the DLQ with an alert. Every step can be repeated safely. Sweepers also re-queue chunks or cards stuck mid-way after a crash. A revision whose build fails stays FAILED and is never visible. The controller stages a new one.

## Department notifications (webhooks)

Each department registers one URL. For every revision that changes its list, it receives:

```
POST <webhook url>
content-type: application/json
x-ph-event-id: <delivery id; the same id on every retry>
x-ph-timestamp: <unix seconds>
x-ph-signature: <lowercase hex HMAC-SHA256 of "<timestamp>.<raw body>">
```

```json
{ "departmentCode": "DEPT07", "revisionNo": 2, "publishAt": "…", "reason": "…",
  "added": ["SSRB260000123"], "removed": ["SSRB260000456"],
  "selected": [{ "rollNo": "SSRB260000123", "rank": 14 }] }
```

**How a department verifies a notification**

1. Read the raw request body as bytes. Do not re-serialise parsed JSON.
2. Compute `HMAC-SHA256(secret, timestamp + "." + rawBody)` as lowercase hex.
3. Compare it with `x-ph-signature` using a constant-time comparison.
4. Reject requests whose timestamp is more than 5 minutes from your clock (replay protection).
5. Deduplicate by `x-ph-event-id`. Apply a list only if its `revisionNo` is greater than the last one you applied, because a retry for an old revision may arrive after a newer one.

The department simulator (`src/simulators/department.ts`) does steps 1–5, using `isFresh()` and `verify()` from `src/lib/hmac.ts`:

```ts
const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
const ok = expected.length === signature.length && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
```

In this demo each department's secret is derived as `sha256("<DEPARTMENT_SECRET_SEED>:<code>")`. In production each department would get its own secret, issued out of band and stored in a secrets manager.

**Retries.** Any non-2xx reply or timeout is retried after 30 s, then 1 min, 2 min and so on, capped at 1 hour, for up to 72 hours of clock time. After that the delivery is marked GAVE_UP and an alert is raised. A department can always **pull** its current list with `GET /api/lookup/departments/{code}/selections`, so a long outage never loses information.
