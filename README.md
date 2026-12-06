# ParikshaHub

ParikshaHub takes the Saptagiri State Recruitment Board's written exam from application to final selection. It covers fees, centre allocation, admit cards, answer sheet scanning, scoring, objections, result publication, and notifications to candidates and departments. It is built so that last year's failures cannot happen again, even under retries, crashes, duplicates and reordering.

- **Live URL:** https://release-claims-elementary-recognition.trycloudflare.com (see [Live demo](#live-demo))
- **Demo video (2:50):** [Watch on Google Drive](https://drive.google.com/file/d/1SZsVnKtRf4i4Lb8X816PjvASSf26Vh2E/view) — captioned, no audio. Covers the architecture, one candidate's flow, and scenario 4 run live with the admit-card worker killed.

All data in this repository is generated and fake. No secrets: every password in `docker-compose.yml` protects a local demo only.

## Demo video

A 2:50 captioned walkthrough (no audio) covers the architecture, one candidate's flow, and scenario 4 run live with the admit-card worker killed.

[Watch the demo video](https://drive.google.com/file/d/1SZsVnKtRf4i4Lb8X816PjvASSf26Vh2E/view)

## Live demo

A running instance is on the web, hosted from a development machine through a Cloudflare quick tunnel. The hostname can change if the machine or the tunnel restarts. It is a demonstration, not a production deployment.

- **Web UI and API:** https://release-claims-elementary-recognition.trycloudflare.com
- **Payment checkout:** https://penalty-education-cleaning-neighbor.trycloudflare.com — candidates are sent here automatically when they pay; you do not need to open it yourself.

All accounts and candidates below are generated fake data.

| Role | Username | Password |
|---|---|---|
| Candidate | `SSRB260000001` | `2003-09-05` (date of birth) |
| Controller of examinations | `controller` | `demo1234` |
| Subject expert | `expert` | `demo1234` |
| Sheet reviewer | `reviewer` | `demo1234` |
| Helpdesk | `helpdesk` | `demo1234` |
| Department | `dept-DEPT01` | `demo1234` |
| Scanning hub | `hub-H01` | `demo1234` |

The seeded exam already has results published, so you can look up `SSRB260000001` / `2003-09-05` on the public result page without logging in. QR checks live at `/verify/<cardId>`.

## One-command setup

You need only Docker (with Compose v2).

```sh
git clone <this repo> parikshahub && cd parikshahub
docker compose up --build
```

This builds one image and starts the whole platform:

- **Stores:** PostgreSQL (one database and role per service), Redis, RabbitMQ and MinIO.
- **Migrations:** they run before anything else.
- **8 services:** gateway, registration, payments, exam, scanning, scoring, lookup and notifications.
- **10 kinds of worker:** payments, allocation, admit cards, ingest (plus a legacy v1 ingest worker), scoring, pipeline, lookup projector, SMS sender, WhatsApp sender, and the notifications scheduler.
- **5 simulators:** payment gateway, SMS vendor, WhatsApp vendor, department endpoint and scanning hub.

A `seed` job then loads a complete demo exam: 600 candidates, paid, seated and with admit cards; sheets scanned and scored; and results published. It takes about a minute on a laptop.

| What | Where |
|---|---|
| Web UI and API (`/api/...`) | http://localhost:8080 |
| Payment gateway simulator (checkout pages) | http://localhost:4001 |
| RabbitMQ console | http://localhost:15672 (ph / ph) |
| MinIO console | http://localhost:9001 (phminio / phminio-local-only) |

`docker compose up -d --build` does the same in the background. `docker compose ps` should show every service `healthy`, with `migrate` and `seed` exited 0.

## Demo logins

| Role | Username | Password |
|---|---|---|
| Candidate | roll number, e.g. `SSRB260000001` | date of birth, e.g. `2003-09-05` (printed at the end of `docker compose logs seed`) |
| Controller of examinations | `controller` | `demo1234` |
| Subject expert | `expert` | `demo1234` |
| Sheet reviewer | `reviewer` | `demo1234` |
| Helpdesk | `helpdesk` | `demo1234` |
| Department | `dept-DEPT01` … `dept-DEPT40` | `demo1234` |
| Scanning hub | `hub-H01` … `hub-H30` | `demo1234` |

The public pages need no login: **Result lookup** (roll number and date of birth), and `/verify/<cardId>`, where the QR code on every admit card points.

## Tests

```sh
docker compose run --rm tests test/unit test/property   # unit tests and fast-check property tests (no stack needed)
docker compose run --rm tests test/e2e                  # every scenario end to end against the running stack
docker compose run --rm tests                           # everything
```

You can also run them without Docker: `npm ci && npm test` runs the unit and property tests on Node 22 or later.

The e2e tests reset the data. Afterwards, run `docker compose run --rm seed` to load the demo again. `E2E_SIZE` (default 1200) caps the scale, and `E2E_SCENARIOS=1,4,11` runs a subset.

## Scenario runner

One command runs any scenario end to end against the running system. It injects the faults and then checks all ten invariants. The same seed always produces the same data and faults.

```sh
docker compose run --rm runner list                       # the scenarios
docker compose run --rm runner scenario 4 --seed 42       # one scenario (default size per scenario)
docker compose run --rm runner scenario 2 --size 20000    # bigger
docker compose run --rm runner all --seed 42              # all of them; a JSON report goes to ./reports/
docker compose run --rm runner demo --size 600            # reload the demo data
```

Each scenario starts by emptying the queues and every service's tables, so run it on a quiet system, not while someone is using the demo. Results for every scenario are in [docs/solution.md](docs/solution.md#6-scenario-results).

The full-scale allocation benchmark (9 lakh applicants and 450 centres, in memory) runs with `docker compose run --rm --entrypoint node runner --max-old-space-size=3000 dist/loadtest/allocation-bench.js`.

## Load test

```sh
docker compose run --rm runner demo --size 3000          # load candidates to look up
docker compose run --rm loadtest --size 3000 --connections 100 --duration 30
docker compose stop scoring scoring-worker pipeline-worker   # optional: prove lookups do not need scoring
docker compose run --rm loadtest --size 3000 --connections 200 --duration 30
docker compose start scoring scoring-worker pipeline-worker
```

The test uses autocannon against `GET /api/lookup/results/{roll}?dob=` through the gateway, cycling through real roll numbers. It prints the request rate, latency percentiles and error count, and saves them in `./reports/`. Our numbers, and where it starts to struggle, are in [docs/operations.md](docs/operations.md#result-day).

## Scaling, killing and restarting

```sh
docker compose up -d --scale admit-card-worker=4 --scale scoring-worker=3   # more copies of any worker
docker compose kill scoring-worker                                          # kill one component
docker compose restart payments                                             # restart one component
docker compose logs -f admit-card-worker                                    # watch it
scripts/trace.sh <trace-id>                                                 # follow one request through every service
```

Each response carries an `x-trace-id` header. The same ID is carried by every event and job the request causes, and it appears in every log line they produce.

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements derived, conflicts and decisions, architecture diagram, boundaries, decision records, scenario pass/fail table, limitations, use of AI |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules; how a department verifies a webhook |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, staff and department endpoint |
| [docs/operations.md](docs/operations.md) | Deployment, admit card release and result day in numbers, what breaks first, monitoring, cost |

## Repository map

```
src/lib/          broker, outbox, inbox, clock, tracing, HTTP, S3, logging (shared plumbing)
src/contracts/    event names and shapes, versions/upcasting, queue topology, fees
src/services/     one folder per service: schema.ts, routes.ts, main.ts, workers
src/simulators/   payment gateway, SMS/WhatsApp vendor, department, scanning hub
src/runner/       scenario runner: steps, invariant checks, one file per scenario
src/loadtest/     result lookup load test, full-scale allocation benchmark
drizzle/<svc>/    SQL migrations per service (generated by drizzle-kit)
web/              React + Vite UI
test/             unit, property (fast-check) and e2e tests
```
