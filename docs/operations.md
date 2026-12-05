# ParikshaHub: operations

All the numbers below were measured on one machine (8 CPUs, 16 GB, everything in Docker Compose), unless they are marked **estimate**.

## Deploying

### The demo (what the live URL runs)

Use one VM with Docker, at least 4 vCPUs and 8 GB, for example an e2-standard-4 on Google Cloud or a t3.xlarge on AWS.

```sh
git clone <repo> && cd parikshahub
cp .env.example .env            # set PUBLIC_URL; set ALLOW_RESET=false and ALLOW_CLOCK_CONTROL=false
                                # if the demo should not be resettable
docker compose up -d --build
docker compose run --rm seed    # demo data: 600 fake candidates (DEMO_SIZE), results published
```

Put a TLS proxy (Caddy, or a cloud load balancer) in front of port 8080. Only the gateway needs to be public. The simulators, RabbitMQ, Postgres, Redis and MinIO stay on the private Docker network.

### Production shape

The same image and the same processes, run on managed infrastructure:

| Piece | Production choice |
|---|---|
| Services and workers | Containers (Kubernetes, ECS or Cloud Run jobs and services), scaled per process type |
| Postgres | Managed Postgres. A small instance shared by registration, exam and notifications; separate instances for payments, scanning and scoring (the write-heavy ones); lookup on its own instance plus read replicas. |
| RabbitMQ | A managed 3-node cluster with quorum queues (Amazon MQ or CloudAMQP) |
| Redis | Managed Redis (clock, rate limits, cache). Losing it costs only cache and rate-limit state, and the clock offset, which is 0 in production. |
| Object storage | S3 or GCS (sheet images, admit cards, result snapshots, photos) |
| Edge | CDN for the static UI. The result API sets `private, max-age=30`, and its 404 before publication is never cached. |

Configuration is environment variables only (see `.env.example` and `docker-compose.yml`). The passwords in `docker-compose.yml` protect a local demo only; in production every secret comes from the platform's secret store. Migrations run as a one-off job (`migrate`) before a release. Every message handler is idempotent and every schema change is additive, so a rolling deploy can mix old and new versions (ADR-8).

## Admit card release

**Load:** 9 lakh applicants need cards in 4 days. 6–7 lakh will try to download them in the first hour.

**How it works.** Allocation writes the seats and queues card jobs of 50 cards each, at bulk priority. The admit card workers render PDFs into object storage. Candidates read their card's status from the lookup read model. They get the PDF if it is ready, or "queued, position N" if it is not. They are never given an error and never wait on a worker.

**Measured.** Scenario 4 renders 3,000 cards with one admit card worker (jobs of 50, `--scale admit-card-worker=N` adds more) and kills the worker half-way. The whole run, including the crash, the restart and the sweep that re-queues unfinished jobs, took about 55 s. That is roughly 50–60 cards per second per worker in this setup (PDF rendering is the cost).

**Estimate.** 9 lakh cards at 55 per second is about 4.5 hours with one worker, and about 30 minutes with 10 workers. Rendering is stateless and parallel, so adding workers is the lever. Object storage writes (about 9 lakh small PDFs) are not the limit.

**Priorities.** A reissued card (centre cancelled, details corrected) is queued at priority 9 and jumps the bulk run. Scenario 3 shows this: reissued cards are ready while the bulk run is still going.

**Back-pressure.** When an outbox has more than 20,000 unpublished bulk messages, new bulk jobs wait. Urgent messages (priority 5 and above) never wait.

## Result day

**Load:** 9 lakh candidates. Most of them refresh at the publication minute, so assume 50,000–100,000 requests per second in the first minutes (**estimate**: 9 lakh people each refreshing every few seconds).

**Why it holds.** At the minute nothing is computed. The revision was staged hours earlier: built, hashed, written to object storage and loaded into the lookup database. The minute only changes what the shared clock says is visible. The read path is `gateway → lookup → Postgres (indexed by revision, roll number)`. It does not touch RabbitMQ, scoring or any other service. Scenario 12 proves this by stopping scoring before the minute.

### Measured (one machine, everything in Docker)

`GET /api/lookup/results/{roll}?dob=` through the gateway, 3,000 different candidates, 15 seconds per row (`docker compose run --rm loadtest`):

| Connections | Requests/s (avg) | p50 | p99 | Errors / non-2xx |
|---|---|---|---|---|
| 50 | 3,260 | 14 ms | 28 ms | 0 / 0 |
| 100 | 3,506 | 28 ms | 51 ms | 0 / 0 |
| 200 | 3,332 | 58 ms | 105 ms | 0 / 1 |
| 400 | 3,273 | 112 ms | 223 ms | 0 / 0 (one request took 4 s) |
| 200, **scoring stopped** | 3,254 | 59 ms | 138 ms | 0 / 0 |

Throughput levels off at about **3,300 requests per second** from 50 connections upward. After that, extra connections only add waiting time (latency grows in proportion). That means one gateway process and one lookup process are saturated, and the machine's 8 CPUs are shared with the load generator and the rest of the stack. At 400 connections one request took 4 s, which is where it starts to struggle. Stopping the scoring services changes nothing, which is the point of the read model. Scenario 12 measured 1,300–1,400 lookups per second with its own mix, on a stack that was also running everything else.

### What breaks first, and what to do about it

1. **Gateway and lookup CPU** (Node is single-threaded per process). The fix is horizontal: run more gateway and lookup replicas behind the load balancer. Each replica is stateless.
2. **Lookup Postgres connections.** Each lookup replica holds a pool. Use PgBouncer and read replicas. The lookup data is read-only after staging, so replicas never lag where it matters.
3. **Login cost.** Candidates authenticate with roll number and DOB, which is a cheap indexed comparison, not bcrypt, so login is not the bottleneck.
4. **The best fix: serve the result itself from a CDN.** Each candidate's result is fixed once the revision is staged. Publish it as a static object per (roll number, DOB hash) behind a signed URL, and the origin sees almost no traffic. This is not built. It is the first thing I would add for the real 9 lakh.

**Sizing estimate.** One lookup process served about 1,200 requests per second on a shared machine. For 75,000 per second, about 60–80 lookup processes (for example 20 pods with 4 processes each) plus gateways, and Postgres read replicas. With a CDN in front, a handful of each is enough.

### Notifications on result day

The SMS vendor allows 100 per second. 9 lakh SMS take 2.5 hours, so the 30-minute target **cannot** be met by SMS alone (D9 in solution.md). Options:
- `RESULT_PRIMARY_CHANNEL=WHATSAPP` sends results on WhatsApp first (no 100/s limit in our contract).
- Buy more SMS throughput (several sender accounts).
- Both: WhatsApp now, SMS at the vendor's limit as a backup.

Measured: 3,000 SMS in 30.3 s, which is 99 per second, at the limit and never over it. The 1.5% silently dropped were all followed by WhatsApp after 10 minutes.

## How queues drain after an outage

- **Retries** use five delay tiers: 1 s, 5 s, 30 s, 2 min, 10 min. After 6 attempts a message goes to `<queue>.dlq` and raises an alert. A message with a newer version than the consumer knows goes to `<queue>.parked`. Nothing is dropped.
- **A crashed worker** loses nothing. Unacknowledged messages go back to the queue. Sweepers (one replica at a time, under an advisory lock) re-queue work stuck in progress, such as admit cards and scoring chunks.
- **A broker outage** stops publishing but not writing. Business transactions still commit with their outbox rows, and relays publish the backlog when the broker returns.
- **A department down for hours** has its webhooks retried with growing back-off for up to 72 hours. It can also pull the latest revision at any time.
- **Seeing and replaying the DLQ.** `GET /api/notifications/admin/queues` lists the depth of every queue, its DLQ and its parked queue. After a fix, `POST /api/notifications/admin/queues/<queue>/replay` with `{"from": "dlq"}` (or `"parked"`, once a consumer that understands the newer version is deployed) moves the messages back to the main queue with a fresh attempt count. Handlers are idempotent, so a replay is safe. Both need the controller role.

## How marks and money stay correct

**Money (invariant 1).**
- The gateway's status query is the truth. Callbacks only trigger a query.
- An attempt with no answer is `CHECKING`, never "failed". The reconciler keeps asking with back-off, and attempts expire after 30 minutes.
- A second capture for an order that is already paid is refunded automatically.
- Each refund has our refund ID as its idempotency key. Duplicated callbacks and retries therefore change nothing.
- The runner checks money against the gateway **simulator's own ledger**, not ours.

**Marks (invariants 4–7).**
- Every sheet image is content-addressed, and every serial is stored once.
- Every mark records its sheet, key version and normalisation version. Scoring is idempotent per (sheet, key version).
- A result is staged only on the final key, with every shift closed and its manifest matched.
- Every revision is an immutable JSONL snapshot with its sha256. Scenario 18 rebuilds a revision and compares the hash.

## Monitoring and alerts

Each service exposes `/health`, and `/admin/check` (internal) returns the invariant counters. Logs are JSON, one line per request and one per handled message, with `traceId`. `scripts/trace.sh <traceId>` follows one request across services.

| Alert | Threshold | Why |
|---|---|---|
| A message lands in any `.dlq` | ≥ 1 | Someone must look; nothing retries it again by itself |
| Any `.parked` queue non-empty | ≥ 1 for 10 min | A newer producer is out before its consumer |
| Payment attempts in `CHECKING` | older than 30 min | The gateway is not answering status queries |
| Duplicate capture refunds | any refund that fails | Money owed to a candidate |
| Outbox backlog | > 20,000 for 5 min | Broker slow or down; back-pressure is engaged |
| Queue depth not falling | admit cards or scoring, 15 min | Workers stuck or too few |
| Revision staged | not LOADED in lookup 1 hour before `publishAt` | Results will not appear at the minute |
| SMS delivery receipts | < 95% after 10 min | Vendor degraded; fallback load rising |
| Webhook failures per department | 1 hour of failures | Department down; call them |
| Lookup p99 latency | > 500 ms | Scale out before it gets worse |
| Invariant counters (`/admin/check`) | any non-zero violation | A correctness bug; stop and investigate |

In production these counters go to Prometheus (or a cloud equivalent), with dashboards per queue and per service.

## Monthly cost (estimate)

Rough list prices. Check current pricing before relying on them.

| Item | Quiet month | Exam month (admit cards + result day) |
|---|---|---|
| Containers (services and workers) | ~₹15,000 (4–6 small instances) | ~₹60,000 (scale-out for 2–3 days) |
| Managed Postgres (4 instances, one with replicas) | ~₹35,000 | ~₹50,000 |
| Managed RabbitMQ (3 nodes) | ~₹15,000 | ~₹15,000 |
| Managed Redis | ~₹5,000 | ~₹5,000 |
| Object storage (about 2 TB of sheet images and cards per exam) and egress | ~₹5,000 | ~₹25,000 |
| CDN | ~₹1,000 | ~₹15,000 |
| SMS (9 lakh × 2–3 messages at about ₹0.15) | – | ~₹4,00,000 |
| WhatsApp (utility messages, about ₹0.12) | – | ~₹1,10,000 |
| **Total** | **~₹75,000** | **~₹6,80,000** |

Messaging is most of the cost, and infrastructure is small by comparison. The demo VM alone costs about ₹10,000 a month.
