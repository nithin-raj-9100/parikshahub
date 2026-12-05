# ParikshaHub — Solution Document

## 1. Derived Requirements

ParikshaHub manages the complete Saptagiri State Recruitment Board examination lifecycle (~9 lakh applicants, 450 centres across 30 districts, 3 shifts over 2 days, 150 questions/shift, ~3,200 posts across ~40 recruiting departments) while upholding ten system invariants:

1. **Application & Financial Correctness (I1):** Candidates submit applications with 3 district preferences, optional fee waiver, photo, and accessibility requirements (`none`, `ground_floor`, `scribe`). Exam fees (₹500) are settled at most once per application; answer-key objections (₹100/question) are refunded at most once when upheld.
2. **Deterministic, Capacity-Safe Allocation (I2, I3):** Every confirmed candidate receives at most one seat in a `(centre, shift)` bucket without exceeding `total_seats`, `ground_floor_seats`, or `scribe_seats`. Re-running allocation on identical inputs produces an identical assignment checksum.
3. **Resilient Admit Cards & Live QR Verification (I8):** Each allocated candidate receives a versioned PDF admit card stored in object storage with an HMAC-signed QR token. Photo updates trigger urgent single-card regeneration ahead of bulk runs; centre cancellations reallocate only affected candidates, supersede old cards, and make superseded QR tokens fail verification immediately.
4. **Resumable Scan Ingestion & Human Review Queue (I4, I5):** 30 district hubs upload batches with manifest hashes and per-sheet SHA-256 verification. Broken uploads resume without duplication; corrupt or unreadable sheets are quarantined into a human review queue without stalling machine-readable scoring.
5. **Versioned Scoring, Shift Normalisation & Clock-Gated Publication (I5, I6, I7):** Every score traces to `(sheet_id, image_sha256, key_id, normalisation_id)`. Revised keys re-score affected sheets and compute per-question candidate explanations. Results are blocked behind a completeness barrier until every expected sheet is disposed, hidden behind a virtual platform clock until the announced minute, and every post-publication change creates an immutable numbered revision with a reason.
6. **Multi-Channel Notifications & Department Webhooks (I9, I10):** Portal delivery is written synchronously as a guaranteed baseline; WhatsApp is attempted primary (`600/s`) with automatic SMS fallback (`100/s`) on vendor failure or unconfirmed receipts (`>60s`). Recruiting departments receive HMAC-signed webhook pushes with exponential backoff retries plus a pull feed. Strict RBAC isolates personal data, photos, and answer sheets per role.

---

## 2. Stakeholder Conflicts, Open Questions & Decisions

| Conflict / Open Question | Stakeholders | Decision Made |
|---|---|---|
| **Provisional vs. final results visibility** | Subject experts & Candidate helpdesk mention provisional results and "why marks changed between provisional and final"; Board Chairman & Invariant 6 forbid showing any result before every sheet is scored against the final key. | **No candidate-visible provisional result.** Provisional keys (`draft` / `active` key releases) are published so candidates can file ₹100 objections before finalisation, while candidate result lookup (`/api/v1/me/results`) stays strictly behind the final-key completeness barrier + `visibleAt` clock gate (HTTP `425` before the minute). Candidate explanations diff key versions so candidates still see per-question mark changes across revisions. |
| **Accessibility needs vs. strict application-time ordering** | Controller wants both fairness by application time and guaranteed ground-floor / scribe seats. | **Three-pass priority allocation:** Within `submittedAtUs` order, `scribe` candidates are placed first, `ground_floor` second, and `general` third (`services/allocation/src/allocator.ts`). This prevents early general candidates from consuming scarce ground-floor/scribe buckets needed by disabled candidates. |
| **Centre cancellation: stability vs. global re-optimisation** | Controller requires moving cancelled-centre candidates without disturbing anyone else. | **Incremental cancellation reallocation:** Only active seats at the cancelled centre are marked cancelled; remaining capacity in all other centres is preserved, and affected candidates are placed deterministically into remaining seats (with an any-district fallback if their 3 preferences are full). |
| **Payment callback vs. status query disagreement** | Finance notes gateway timeouts, duplicate callbacks, and callback/status disagreements. | **Idempotent intent + event log:** `payment_intents` enforces `UNIQUE(idempotency_key)`, `payment_events` enforces `UNIQUE(provider_event_id)`, and an explicit reconciliation endpoint queries the gateway status API. Whichever path confirms success first transitions the intent once and emits one `payment.succeeded` outbox event. |
| **When scoring must wait for unreadable sheets** | Scanning agency flags sheets that cannot be read by machine (`needs_review`, `corrupt`). | **Score immediately, gate publication:** Machine-readable sheets are scored and normalised immediately (`35/40` do not wait). `POST /api/v1/admin/result-revisions/:id/publish` enforces the completeness barrier (`HTTP 409`) if `received < expected` or `review_pending > 0`. |
| **SMS 100/s rate limit & 2% silent drop vs. WhatsApp late receipts** | IT cell warns SMS drops 2% silently and caps at 100/s, while WhatsApp costs more and sends receipts late. | **Portal baseline + WhatsApp primary + SMS timeout fallback:** `portal` delivery row is written immediately (`delivered`) so every candidate has at least one channel. WhatsApp dispatches first via Redis token bucket (`600/s`); a SQL sweeper promotes any WhatsApp delivery still unconfirmed after `60s` (or failed after 3 attempts) to SMS (`100/s`), deduplicated by `UNIQUE(dedupe_key)`. |
| **Late, out-of-order centre attendance** | Offline centres upload attendance hours late. | **Effective-time + sequence resolution:** `attendance_current` updates only when `(effective_at, source_seq)` is newer than the stored tuple. Absent candidates with uploaded sheets are flagged `absent` and excluded from `score_facts`; a later `present` correction reconciles disposition and triggers scoring. |

---

## 3. Architecture Diagram

```mermaid
flowchart LR
  Web["React + Vite SPA"] --> GW["API Gateway (:3000)"]
  SimPay["Payment Gateway Sim (:4101)"] --> GW
  SimHub["Scanning Hub Sim (:4104)"] --> GW
  SimWA["WhatsApp Sim (:4103)"] --> GW
  SimSMS["SMS Sim (:4102)"] --> GW

  GW --> Identity["Identity (:3001)"]
  GW --> App["Application (:3002)"]
  GW --> Pay["Payment (:3003)"]
  GW --> Alloc["Allocation (:3004)"]
  GW --> Card["AdmitCard (:3005)"]
  GW --> Scan["Scanning (:3006)"]
  GW --> Score["Scoring (:3007)"]
  GW --> Notify["Notification (:3008)"]
  GW --> RM["ReadModel (:3009)"]

  Identity & App & Pay & Alloc & Card & Scan & Score --> Outbox["PG Outbox -> Redis Streams"]
  Outbox --> RM
  Outbox --> Notify
  Alloc & Card & Scan & Score & Notify <--> BullMQ["Redis BullMQ Queues"]
  Card & Scan & App <--> S3["S3 Object Storage (MinIO / Tigris)"]
  Notify --> SimWA & SimSMS & SimDept["Department Endpoint Sim (:4105)"]
```

---

## 4. Service & Worker Boundaries

Each domain service owns its own PostgreSQL database (`pariksha_<service>`), preventing cross-database joins and isolating write locks:

| Service / Worker | Database | Owned Data & Responsibility | Why Isolated Here |
|---|---|---|---|
| `gateway` | — | Routing, CORS, `x-trace-id` injection, static SPA serving | Single public ingress; decouples internal ports from clients |
| `identity` | `pariksha_identity` | Users, roles, bcrypt credentials, candidate contact lookup | Auth & PII stay separate from operational exam tables |
| `application` | `pariksha_application` | Applications, 3 preferences, waivers, photo keys, confirmation sequence | High-write intake; emits `application.confirmed` / `photo.changed` |
| `payment` | `pariksha_payment` | Payment intents, provider event dedupe, refunds, gateway webhooks | Strict financial idempotency boundary |
| `allocation` | `pariksha_allocation` | Centres, shift capacities, allocation runs, seat allocations, cancellations | Single-writer deterministic heap allocator (`q.allocation.run`) |
| `admitcard` | `pariksha_admitcard` | Card runs, versioned cards, QR HMAC tokens, S3 PDF rendering | Separates `q.card.bulk`, `q.card.priority`, and `q.card.urgent` |
| `scanning` | `pariksha_scanning` | Scan batches, sheet manifests, SHA-256 validation, review queue, attendance | Isolates high-volume hub chunk uploads and S3 sheet storage |
| `scoring` | `pariksha_scoring` | Answer keys, key releases, score facts, normalisations, objections, result revisions | Versioned immutable scoring & completeness publication barrier |
| `notification` | `pariksha_notification` | Candidate notifications, channel deliveries, department webhooks & pull feed | Absorbs vendor rate limits (`100/s` SMS, `600/s` WhatsApp) and retries |
| `readmodel` | `pariksha_readmodel` | `card_lookup`, `qr_lookup`, `result_lookup`, `merit_lookup`, `event_log`, `Clock` | Serves 20L result lookups & QR checks even if `scoring` is down; rebuildable from history |

---

## 5. Key Architecture Decision Records (ADRs)

- **ADR-1: Transactional PostgreSQL Outbox + Redis Streams + Postgres Inbox (instead of direct Redis publish).**
  Writing to `outbox` inside the same SQL transaction as state mutations guarantees state and events never disagree on crash. An advisory-locked relay pushes to Redis Streams (`pariksha:events`), and consumers enforce `UNIQUE(consumer, event_id)` in `inbox`.
- **ADR-2: Dual-layer queues — BullMQ for work queues, Redis Streams for domain facts.**
  BullMQ gives concurrency limits, exponential backoff retries, stall detection (`30s`), and `q.deadletter` for jobs (`q.card.bulk`, `q.card.urgent`, `q.scan.score`, `q.department.deliver`), while Redis Streams fans out immutable domain events to multiple consumer groups.
- **ADR-3: Separate priority queues for urgent admit-card updates.**
  Photo updates route to `q.card.urgent` and centre cancellations to `q.card.priority`, ensuring neither waits behind a 9-lakh `q.card.bulk` backlog.
- **ADR-4: Clock-gated ReadModel projection.**
  `result.revision.prepared` materializes `result_lookup` before the announced minute so publication at minute `T` is a tiny metadata flip (`result.revision.published`) plus `Clock.nowMs() >= visibleAt` check — avoiding thundering-herd projection lag at `T`.
- **ADR-5: Per-service PostgreSQL databases in one Postgres cluster + single-supervisor container on Railway.**
  Separate logical databases (`pariksha_<service>`) preserve strict schema boundaries while keeping deployment simple (one container via `tools/supervisor` on Railway Hobby tier, or independently scalable service containers in production).

---

## 6. Scenario Verification Status

| # | Scenario | Status | Notes |
|---|---|---|---|
| 1 | Payment timeout then duplicate late success callback | **Passed** | Verified via `npm run scenario -- --scenario 1 --seed 42` |
| 2 | Allocation at scale: no overfill, accessibility met, deterministic rerun | **Passed** | Verified via `npm run scenario -- --scenario 2 --seed 42 --scale 1000` |
| 3 | Centre cancellation: only affected move, cards reissued, old invalid, 1 notification | **Failed** | Failed at `superseded 0` during card reissuance assertion; needs investigation |
| 4–18 | Card crash recovery, photo jump, polling, broken upload, review queue, objections, key revision, scoring crash, clock gate, notification fanout, corrected normalisation, offline attendance, corrupt sheet, v1/v2 events, merit rebuild | **Implemented, not run** | Implemented in `tools/scenario-runner/src/scenarios.ts` and compiled cleanly; execution skipped per request to prioritize deployment and deliverables |
| Unit / PBT | Allocator (`I2/I3`), Scoring math, State-machine random action sequences (`I1/I8/I9/S15`) | **Passed (10/10)** | Verified via `npm run test:unit` (Vitest + `fast-check`) |

---

## 7. Known Bugs & Limitations

1. **Scenario 3 (`superseded 0`) failure:** In `services/admitcard/src/index.ts`, `centre.reallocated` calls `invalidateCards` and then enqueues a `q.card.priority` job. Under timing/state conditions in Scenario 3 (`--seed 47`), the check for superseded cards saw `0`. Needs targeted debugging of `admit_cards.exam_id` / `invalidateCards` vs `processBatch`.
2. **Scenarios 4–18 and Scaled Load Test not executed end-to-end:** Code and CLI runners (`tools/scenario-runner`, `tools/load-test`) compile and typecheck cleanly, but live end-to-end execution of Scenarios 4–18 and `autocannon` load benchmarks were skipped to prioritize Railway deployment and documentation.
3. **Single-container supervisor on Railway:** On Railway's trial/hobby setup, `tools/supervisor` runs all 9 services + gateway + 5 simulators in one container so internal hops hit `localhost`. For real 9-lakh production traffic, `readmodel`, `admitcard`, `scoring`, and `notification` would deploy as separate horizontally scaled containers behind a load balancer.
4. **In-memory `centreCache` / `examCache` in `admitcard`:** Small static metadata maps speed up PDF rendering; fine for immutable exam metadata, though dynamic centre edits would require cache TTL/invalidation.
5. **Walkthrough video:** Slot reserved in `README.md`; needs recording and link insertion before final form submission.

---

## 8. AI Usage & Verification

- **Pre-build design:** Used a 12-agent research + adversarial critique workflow to derive stakeholder conflicts (provisional vs. final, accessibility priority, outbox/inbox guarantees, clock-gated read models) prior to writing code.
- **Implementation & hardening:** Generated the TypeScript monorepo services, migrations, simulators, React UI, and Vitest/property-based tests with AI assistance, then verified and fixed concrete issues discovered by running the stack:
  - Added `pool.on('error')`, TCP keepalive, and outbox advisory-lock reconnection in `packages/platform/src/db.ts` and `packages/platform/src/outbox.ts` after observing `ETIMEDOUT` crashes over remote Postgres.
  - Replaced cross-database scenario harness queries with internal API calls and scoped `centres`/`centre_shift_capacity` by `exam_id`.
  - Fixed `Dockerfile` `NODE_ENV=production` skipping `devDependencies` (`tsc`/`vite`) during `npm ci`, synced `package-lock.json` across `tools/*` workspaces, and wired `supervisor` to Railway's dynamic `PORT`.
  - Verified live Railway deployment (`https://parikshahub-production-1eaab04a.up.railway.app`) across `/health`, SPA delivery, all 6 demo role logins, and `/api/v1/admin/invariants`.
