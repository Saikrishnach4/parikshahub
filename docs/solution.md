# ParikshaHub: solution

## 1. What I built first, and why

The brief says nobody finishes. So I built the **core that keeps the ten invariants true under failure** before building anything that looks good:

1. **Plumbing that makes failure boring.** A transactional outbox, idempotent consumers (an inbox), retry tiers, DLQs, parked queues, priorities, back-pressure, a clock the system can be told, and trace IDs. Every service uses the same small library in `src/lib`, so each rule is implemented once.
2. **The money path and the seat path** (scenarios 1–5). These were last year's most visible failures.
3. **The sheet → mark → result path** (scenarios 7–18). Every step is versioned and every step can be repeated safely.
4. **The scenario runner.** It drives the live system only through its HTTP interfaces and the simulators' fault switches, then checks every invariant from outside.
5. Last of all, a plain UI with a page per role.

## 2. Requirements I derived

| # | Requirement | Where it comes from |
|---|---|---|
| R1 | An exam fee order exists **once per applicant**. At most one payment attempt is open at a time. The gateway's **status query is the truth**, and callbacks are only hints. | Finance; invariant 1 |
| R2 | A capture that arrives for an order already paid is **refunded automatically** (a duplicate capture). | Finance; invariant 1 |
| R3 | Each objection costs ₹100 per question, and each upheld objection is refunded **exactly once**. The refund idempotency key is our refund ID. | Finance; invariant 1 |
| R4 | Allocation is a **pure, deterministic function** of the applicants and the slots. Its output hash is stored, and re-running it gives the same hash. | Controller; invariant 3 |
| R5 | Accessibility needs are seated first, on ground-floor seat numbers, within the scribe places. | Controller |
| R6 | After admit cards exist, a full re-allocation is **refused**. A cancelled centre triggers a **relocation** that moves only that centre's candidates and keeps their shift where possible. | Controller; scenario 3 |
| R7 | Admit cards are **versioned**. At most one valid card per candidate, enforced by a partial unique index. Older versions are INVALID everywhere, including the QR check. | Invariant 8 |
| R8 | An upload is **resumable and idempotent**: a manifest with hashes, then one PUT per sheet. Storage is content-addressed, and a serial is stored once. | Scanning agency; invariant 4 |
| R9 | A sheet reaches scoring only when attendance says the candidate was **present**. The newest attendance record wins, whatever order the records arrive in. | Scenario 15 |
| R10 | Answer keys and normalisation are **versioned data**. Every mark records its sheet, key version and normalisation version. | Invariant 5 |
| R11 | A result is staged only when every shift is **closed** (with a manifest hash) and every sheet is scored on the **final** key. It becomes visible at `publishAt` on the shared clock, and not before. | Chairman; invariant 6 |
| R12 | Corrections are **numbered revisions with a reason**. Candidates see the full history and why their marks changed. | Chairman; invariant 7 |
| R13 | Result lookups, admit card status and QR checks are served from a **read model** (the lookup service) that needs neither the broker nor scoring. | IT cell; scenario 12 |
| R14 | Notifications are rows before they are messages: unique per (candidate, ref, channel). Vendor dedupe uses our row ID. An unconfirmed SMS **falls back to WhatsApp once**. | IT cell; invariant 9 |
| R15 | Departments get **signed** webhooks, retried for up to 72 h, and can always **pull**. | Departments |
| R16 | Every role sees only what it needs. Candidates see only themselves. Helpdesk sees masked contact details. The QR check shows no name or photo. | Invariant 10 |

## 3. Conflicts and open questions, and what I decided

| # | Conflict or open question | Decision |
|---|---|---|
| D1 | **"Publish at the exact minute" vs "never wrong".** Publishing fast risks publishing wrong. | Results are **staged in advance**: built, hashed, stored in S3 and loaded into the read model. The minute only flips visibility. If staging is not complete, there is nothing to publish (R11). |
| D2 | **Provisional key vs invariant 6.** Do candidates see marks under the provisional key? | No published *result* uses a provisional key. During the objection window candidates see their **response sheet marked against the provisional key**. Results are only ever computed on final keys, and each entry lists the questions where the final key changed that candidate's marks. |
| D3 | **"Results go live for everyone at once"** across several lookup replicas. | Every process reads the same **shared clock** (real time plus an offset in Redis, refreshed every 200 ms), and visibility is computed from it. Replicas flip within about 200 ms of each other. A CDN or cache must not cache a "not published" answer past the minute: the 404 has no cache headers, and the 200 has `max-age=30`. |
| D4 | **Fair allocation vs "allocate by district preference, then application time"** vs accessibility. | Candidates with accessibility needs go first (scribe, then ground floor). Everyone else goes in application-time order. Each candidate takes their highest district preference with space. Inside a district the slot with the most free seats of the kind they need wins, so centres fill evenly and a later cancellation has room. Application-time ties are broken by roll number. Candidates whose 3 districts are all full go to the emptiest slot anywhere (`preferenceRank 0`) rather than staying unseated, and this is reported. Scribe places are a per-centre limit. |
| D5 | **Re-running allocation must give the same result, but a centre can cancel.** | A full re-run on the same data is identical (by hash). After cancellation the data is *different*, so we run a separate, minimal **relocation** instead of a full re-run. A full re-run would move people who do not need to move. |
| D6 | **Merit ties after "fewer wrong, earlier DOB".** | Then roll number, which makes the order total and deterministic. |
| D7 | **Multiple marks on one question.** | The brief does not say. Scored 0 and **not counted as wrong** (no −0.25), because a candidate who marked the right answer among others should not be penalised. It is recorded as `multiple` in the result so the helpdesk can explain it. |
| D8 | **Normalisation details.** | Population SD. A shift with SD 0 gets the overall mean. Rounding is half away from zero to 2 places. Raw marks are kept in integer quarter points (+4, −1, 0), so raw scores are exact, and inputs are sorted before summing so the same data always gives the same bits. |
| D9 | **SMS capacity: 9 lakh in 30 minutes at 100/s is impossible** (100/s gives 1.8 lakh in 30 min). | Documented in operations.md. For result day the primary channel is configurable (`RESULT_PRIMARY_CHANNEL=WHATSAPP`), or several SMS accounts can be used. The 30-minute target is met by WhatsApp plus the result page, and SMS keeps going at the vendor's limit. The fallback rule still holds: an SMS without a receipt is followed by WhatsApp. |
| D10 | **SMS vs WhatsApp duplicates.** "Never the same notification twice on the same channel". | At most one row per channel per ref, and the vendor dedupes on our row ID. The WhatsApp fallback is a *different* channel and is sent only for SMS that were sent and not confirmed within `FALLBACK_AFTER_MS` (10 min). SMS still waiting in the rate-limited queue do not count as unreached. A late SMS receipt after the fallback means the candidate got the result on two channels. The invariant allows this, and it is the right trade for "every candidate is reached". |
| D11 | **WhatsApp opt-in.** | Generated data has an opt-in flag. I assumed that registering for the exam includes consent to exam notices on both channels (they are service messages). The flag is stored but not yet used to block the fallback. This is listed as a limitation. |
| D12 | **Department ordering.** A retry for revision 1 may arrive after revision 2. | Every webhook carries `revisionNo` and the full list. Departments apply only a higher revision (documented in events.md). Deliveries are ordered by revision on our side as well. |
| D13 | **Attendance arriving late, out of order, or contradicting a scanned sheet.** | Last `recordedAt` wins. A sheet without attendance is **held** (not lost, not scored). ABSENT means the sheet is flagged, and withdrawn if it had already been released. A shift never closes while any sheet is still open (waiting for review or rescan). It also refuses to close while present candidates have no sheet, unless the controller forces it, which is recorded on the closure. |
| D14 | **"Scoring does not wait for unreadable sheets unless it must".** When must it? | Scoring and provisional marking proceed with the readable sheets. **Closing a shift**, and therefore publishing, must wait for every sheet of that shift to be read by a person or voided. |
| D15 | **Rescans vs duplicates.** | The same bytes are a duplicate (no-op). A different image for a sheet already read is a CONFLICT: the first image is kept and the conflict recorded. A new image replaces only a **corrupt** one. |
| D16 | **Candidate login.** | Roll number plus date of birth, as on most recruitment portals. Staff use username and password (bcrypt). The gateway issues a JWT and passes the identity to services. Services never trust a client-supplied identity header. |

## 4. Architecture

```mermaid
flowchart LR
  subgraph clients[Clients]
    web[Web UI / candidates / staff]
    hubs[Scanning hubs]
    depts[Department servers]
  end
  gw[gateway<br/>auth, routing, clock]
  web --> gw
  hubs --> gw
  subgraph services[Services: each owns its Postgres database]
    reg[registration]
    pay[payments]
    exam[exam]
    scan[scanning]
    score[scoring]
    look[lookup<br/>read model]
    notif[notifications]
  end
  gw --> reg & pay & exam & scan & score & look & notif
  bus{{RabbitMQ<br/>topic exchange ph.events<br/>+ job queues}}
  reg & pay & exam & scan & score & notif -- outbox --> bus
  bus --> reg & pay & exam & scan & score & notif
  bus --> proj[lookup-projector]
  proj --> look
  subgraph workers[Workers: scale independently]
    pw[payments-worker<br/>refunds, reconciler]
    aw[allocation-worker]
    acw[admit-card-worker]
    iw[ingest-worker v2<br/>+ legacy v1]
    sw[scoring-worker]
    plw[pipeline-worker]
    snd[sms / whatsapp senders]
    sch[notifications-scheduler<br/>dispatch, fallback, webhooks]
  end
  bus --> pw & aw & acw & iw & sw & plw & snd
  s3[(MinIO<br/>sheets, admit cards,<br/>result snapshots, photos)]
  acw & iw & plw & scan --> s3
  redis[(Redis<br/>shared clock, rate limits,<br/>lookup cache)]
  pay <--> gwsim[payment gateway sim]
  snd --> sms[SMS sim] & wa[WhatsApp sim]
  sch -- signed webhooks --> depts
```

### Service boundaries and the reasons for them

| Service | Owns | Why it is separate |
|---|---|---|
| registration | applicants, photos, staff logins | Personal data in one place, behind one access policy |
| payments | orders, attempts, callbacks, refunds | Money has its own consistency rules and audit trail. Nobody else writes it. |
| exam | centres, slots, seats, allocation runs, admit cards | Seats and cards change together (a relocation reissues cards in the same transaction) |
| scanning | batches, uploads, sheets, attendance, shift closures | Night-time, bursty, network-facing load, isolated from everything else |
| scoring | keys, scores, objections, normalisation, revisions, merit | All marks logic and its versions in one place. It is never on the result-day read path. |
| lookup | people, admit status, card validity, revisions, results | Result day load lands here only. It is rebuildable from events and snapshots, and has no broker dependency on its read path. |
| notifications | contacts, messages, departments, webhooks, alerts | Vendor rate limits, retries and fallback, away from business services |
| gateway | nothing | Authentication, routing, shared clock control, static UI |

**No service reads another's database.** Each one has its own Postgres database and role, with CONNECT revoked from PUBLIC (`infra/postgres/init.sql`). Everything crosses boundaries as events, jobs or HTTP through the gateway.

## 5. Decision records

**ADR-1: RabbitMQ as the broker.** I need per-queue retry delays, DLQs, message priorities (a reissued card must jump a 9-lakh bulk run), prefetch-based back-pressure and competing consumers. RabbitMQ does all of these natively: TTL plus dead-letter exchange tiers, `x-max-priority`, and `basic.qos`. Kafka would give replay and ordering, but no priorities or per-message delays, and replay is covered here by the outbox tables and S3 snapshots. Redis Streams or BullMQ would tie queues to the cache, which I want to be able to lose. *Cost:* RabbitMQ does not keep history, so read models are rebuilt from S3 snapshots and service tables, not from the broker.

**ADR-2: Transactional outbox and inbox everywhere.** State and announcements cannot disagree (the brief's crash-between-the-two rule). Every event and job row is written in the business transaction. A relay claims rows with `FOR UPDATE SKIP LOCKED`, publishes with publisher confirms, then marks them published. Consumers record `(consumer, messageId)` in the same transaction as their effect. *Cost:* at-least-once delivery with a small delay (the relay polls every 100–500 ms), and the outbox table grows (see limitations).

**ADR-3: The gateway status query is the truth for money.** Callbacks are recorded, signature-checked, and then used only as a trigger to *query*. A reconciler asks the gateway about every open attempt on a back-off schedule, and attempts expire after 30 minutes. Timeouts become `CHECKING`, never "failed", so the candidate is told not to pay again.

**ADR-4: Allocation is a pure function plus one transaction.** `allocate()` is pure and deterministic, and is tested with fast-check. The worker loads inputs, computes, and writes all seats in **one transaction**, guarded by a database `CHECK (allocated <= capacity)` and unique `(centre, shift, seat)`. So even a bug cannot overfill. 9 lakh applicants allocate in about 1.3 s in memory.

**ADR-5: Versioned admit cards, enforced by the database.** A partial unique index allows one PENDING or READY card per applicant. Superseding is "insert new version, mark old SUPERSEDED, emit invalidated" in one transaction. The lookup's card validity table treats INVALID as terminal, so a late "issued" event for an old version cannot revive it.

**ADR-6: Claim check for results.** A revision's full merit list is written as JSONL to object storage, with its sha256 in the event. Lookup loads it into its own tables, verifies the hash, and only then marks it LOADED. This keeps big payloads off the broker, gives a byte-exact record of what was published (scenario 18 rebuilds and compares the hash), and lets a new lookup replica catch up without scoring.

**ADR-7: The shared clock.** Time comes from `SharedClock`: real time plus an offset stored in Redis. Production never sets the offset (`ALLOW_CLOCK_CONTROL=false`). Tests move it forward to reach publication minutes, objection deadlines, payment expiry, webhook back-off and the SMS fallback without waiting. Unit tests use `ManualClock`.

**ADR-8: Event versioning by upcasting and parking.** Producers stamp `version`. Consumers upcast older versions to the newest shape they know (`scan.sheet-read` v1 → v2), and **park** newer ones instead of failing. Old and new producers really run side by side in compose (`ingest-worker-legacy` publishes v1).

**ADR-9: Crash-only processes.** On losing the broker or database a process exits, and Docker restarts it. Unacknowledged work is redelivered, and every handler is idempotent. Sweepers re-queue work stuck after a crash (admit cards, scoring chunks), and only one replica runs each sweep, under a Postgres advisory lock.

**ADR-10: One image, many processes; Drizzle migrations per service.** It is simpler to build and run, and each service still has its own schema and migration history (`drizzle/<service>/`).

## 6. Scenario results

The runner is `docker compose run --rm runner all --seed 42`. These are its results on one 8-CPU, 16 GB machine, with every scenario at its default scale. Each row also checks all ten invariants (PASS, or SKIP where the scenario never reaches that stage).

| # | Scenario | Result | Time | Checks | Invariants (pass/skip/fail) | Evidence |
|---|---|---|---|---|---|---|
| 1 | Gateway times out, then the success callback arrives twice (once an hour late) | **PASS** | 12 s | 8/8 | 2/8/0 | 1 capture despite a timeout and 3 callbacks; refund reconciled with the gateway ledger |
| 2 | Allocation: no overfill, accessibility met, identical on re-run | **PASS** | 27 s | 7/7 | 4/6/0 | identical seat hash on re-run (f5c0398bd03b); 0 overfilled slots |
| 3 | Centre cancelled: move only its candidates, reissue cards, notify once | **PASS** | 60 s | 5/5 | 6/4/0 | only the cancelled centre's candidates moved; 50/50 sampled notified once |
| 4 | Admit card worker killed half-way; no gaps, no duplicates | **PASS** | 55 s | 6/6 | 5/5/0 | worker killed with 850 of 3,000 cards ready; all 3,000 ready afterwards, 1 valid card each |
| 5 | Photo updated mid bulk run: only that card regenerated, ahead of the queue | **PASS** | 56 s | 3/3 | 5/5/0 | only that candidate's card regenerated; the old one is invalid |
| 6 | Download rush during generation: queue position shown, no errors | **PASS** | 56 s | 3/3 | 5/5/0 | 3,000 requests at ~1,190/s, 0 errors, p99 310 ms; queued candidates all saw a position |
| 7 | Upload breaks and resumes; another hub uploads the same batch twice | **PASS** | 20 s | 7/7 | 5/5/0 | resumed upload and a duplicate upload from a second hub: each sheet stored once |
| 8 | Unreadable sheets go to people; scoring carries on; shift close waits for them | **PASS** | 22 s | 5/5 | 5/5/0 | unreadable sheets flagged for people; scoring carried on; shift closed only after review |
| 9 | Objections filed and paid; upheld ones refunded exactly once | **PASS** | 91 s | 3/3 | 5/5/0 | 600 objections; 300 upheld, 300 refunds at the gateway, each exactly once |
| 10 | Revised key (3 answers changed, 1 dropped): re-score, re-normalise, explain | **PASS** | 23 s | 6/6 | 8/2/0 | revised key re-scored; every sampled change explained |
| 11 | Scoring worker crashes half-way through re-scoring | **PASS** | 45 s | 5/5 | 8/2/0 | scoring worker killed mid-run; every run finished once; marks match an independent re-mark |
| 12 | Results live at the minute for everyone; lookups work with scoring stopped | **PASS** | 52 s | 4/4 | 8/2/0 | 3,000 lookups at ~1,300–1,400/s, 0 failed, p99 ≤ 100 ms, scoring stopped |
| 13 | SMS at 100/s with 2% silent drops: unreached found, reached on WhatsApp, no duplicates | **PASS** | 279 s | 4/4 | 9/1/0 | 3,000 SMS at 99/s (limit 100); 46 silently dropped; 46 WhatsApp fallbacks; 0 duplicates |
| 14 | Wrong normalisation corrected after publication; ranks change; a down department still told | **PASS** | 77 s | 5/5 | 8/2/0 | revision 2 published; ranks changed; a down department refused, then received it; no bad signatures |
| 15 | Late, out-of-order attendance; a sheet for an absent candidate is flagged, not scored | **PASS** | 24 s | 6/6 | 5/5/0 | late and out-of-order attendance resolved by newest record; absent candidate's sheet held, not scored |
| 16 | Corrupt sheet image: nothing blocked behind it, an alert raised, rescan accepted | **PASS** | 21 s | 5/5 | 5/5/0 | corrupt image alerted; later sheets not blocked; rescan replaced it |
| 17 | Event shape change: v1 and v2 producers side by side; unknown v3 parked | **PASS** | 24 s | 4/4 | 8/2/0 | v1 and v2 producers side by side; unknown v3 parked, not lost |
| 18 | Merit list deleted, rebuilt from history, identical to the published one | **PASS** | 23 s | 5/5 | 8/2/0 | merit list deleted and rebuilt: hash identical to the published snapshot |

**18 of 18 pass.** Provenance, stated plainly: rows 1–12 and 14–18 come from one full `runner all --seed 42` run (a stack started from `down -v`, built from this code before the last two fixes). Scenario 13 failed in that run because the virtual machine itself froze for several minutes (the host paused it; the runner's own clock jumped past its deadline), and failed again in a second full run on invariant 9 (105 phones got an SMS twice) when it directly followed another scenario. I traced the second failure to a sender that was still working through an old job after the previous scenario's reset, and fixed it (the sender now re-checks that the row is still queued right before each send). Scenario 13 is the row from a rerun after the fix, and it also passed when run straight after scenario 12. I did **not** complete a single uninterrupted 1→18 run after those two fixes, because long runs on this machine kept being cut off. Run `docker compose run --rm runner all --seed 42` (roughly 15–20 minutes of scenario time on a quiet 8-CPU machine) to reproduce the whole table.

**Scale honesty.** The code paths are the real ones, but the sizes are scaled down to fit one machine. Scenario 2 runs 3,000 applicants through the live system. The same `allocate()` was also run at the full 9 lakh by `allocation-bench` (about 1.3 s, 0 overfilled slots, 0 accessibility misses, identical hash on re-run). Scenarios 4 and 11 use 3,000 candidates, scoring chunks of 100 and admit card jobs of 50, so a crash really lands mid-run. Scenario 9 files 600 objections, not 12,000. Scenario 13 sends 3,000 SMS at the real 100/s limit with the real 2% silent drop rate.

## 7. Tests

- **Unit tests** (`test/unit`): marking (including dropped questions, multiple correct answers and multiple marks), normalisation (SD 0, rounding), merit tie-breaks, sheet format (round trip, faint, truncated, flipped pixels), allocation and relocation.
- **Property tests** (`test/property`, fast-check):
  - **Invariants 2 and 3:** random centres, applicants and accessibility needs; random sequences of centre cancellations. No slot over capacity, everyone seated once, needs met, deterministic under input reordering.
  - **Invariant 4:** random sequences of uploads (duplicates, conflicting images, corrupt images, rescans). Every serial is stored once and a readable image is never replaced. Also round-trips the sheet format for random answers.
- **End-to-end tests** (`test/e2e`): every scenario through the runner against the live stack. A scenario fails if any of its own checks fails or any invariant fails.

## 8. Known bugs and limitations

- **Simulator state is in memory.** Restarting a simulator forgets its ledger. That is fine for tests, but it is not a real gateway.
- **Revision building holds one revision's entries in memory** (about 9 lakh small objects, roughly 300–500 MB at full scale). That is fine on one large worker. A streaming build would be better.
- **The outbox and inbox tables are never archived.** In production a nightly job would delete published rows older than N days.
- **The runner's reset needs a quiet system.** It truncates tables and purges queues, so in-flight work from a previous run is dropped. It is disabled with `ALLOW_RESET=false`, which should be the production setting.
- **WhatsApp opt-in is not enforced for the fallback** (see section 3).
- **Attendance and sheet review are API-only for hubs.** The hub page in the UI shows batch status only. A hub uploads with the API, as the simulator does.
- **One Postgres server for all service databases in compose.** The databases are separate (own role, no cross-access), but they share one server. In production each could have its own instance.
- **The gateway answers 500, not 503, when a whole upstream service is stopped** in one path (seen in scenario 12 with scoring down). Lookups are unaffected; the status code is cosmetic but should be 503.
- **Long runs on one machine.** The full 18-scenario run was never completed in one uninterrupted pass after the final two fixes (section 6).
- **Not built:** candidate self-registration forms (applications are imported in bulk), photo moderation, the per-centre attendance UI, and archival of old revisions.
- **The scale tests are scaled down** (section 6). At full scale I have measured only allocation (in memory) and the result lookup load test (operations.md).

## 9. Where I used AI, and how I checked it

An AI coding assistant wrote most of the first drafts of the code and documents, from my design notes, the brief and the decisions above. I checked the output by:

- reading every module and keeping them small enough to explain line by line;
- making the scenario runner check behaviour from outside, through the HTTP interfaces and the simulators' own ledgers (for example, money is reconciled against the gateway simulator's ledger, not the payments service's own view);
- writing property tests for the invariants rather than trusting hand-picked cases;
- running every scenario against the live stack, and fixing what failed. Examples it caught:
  - a missing privacy check on objection orders;
  - a channel crash when checking the depth of a parked queue;
  - a too-eager SMS fallback that counted queued messages as unreached;
  - refund retries that took longer than the test allowed;
- writing down every place where the brief was silent, with the decision taken (section 3).
