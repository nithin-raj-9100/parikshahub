# ParikshaHub — Operations Document

## 1. Deployed Architecture & Environment

- **Live URL:** `https://parikshahub-production-1eaab04a.up.railway.app`
- **Compute:** Railway service `parikshahub` built from [`Dockerfile`](../Dockerfile) running `node tools/supervisor/dist/index.js` (API gateway on `$PORT`, 9 microservices on `3001–3009`, 5 simulators on `4101–4105`).
- **PostgreSQL 18 (`Postgres`):** 1 logical database per service (`pariksha_identity`, `pariksha_application`, `pariksha_payment`, `pariksha_allocation`, `pariksha_admitcard`, `pariksha_scanning`, `pariksha_scoring`, `pariksha_notification`, `pariksha_readmodel`) on Railway private network (`postgres.railway.internal`).
- **Redis 8.2 (`Redis`):** Persistent AOF/RDB instance backing BullMQ job queues, Redis Streams (`pariksha:events`, `pariksha:events:dlq`), virtual `Clock` offset, and vendor token-bucket rate limiters.
- **Object Storage (`pariksha-files`):** Tigris S3-compatible bucket (`https://t3.storageapi.dev`) storing candidate photos, scanned answer sheets, and rendered admit-card PDFs (MinIO locally via [`docker-compose.yml`](../docker-compose.yml)).

---

## 2. Scale Sizing: Admit Card Release & Result Day

### A. Admit Card Release (9 Lakh Downloads in 48 Hours)
- **PDF Generation Volume:** 900,000 PDFs (~15–25 KB each ≈ **18 GB** total in S3).
  - Pre-generated in background batches of `20` candidates across `q.card.bulk` (`concurrency: 4` per worker replica).
  - At ~30 ms/card per worker loop locally against co-located Postgres/S3 (~130 cards/sec per worker instance), **10 `admitcard` worker replicas** generate 900,000 cards in **~11.5 minutes**.
- **Download Traffic:** 900,000 downloads over 48 hours averages **5.2 downloads/sec**, with initial release bursts around **150–300 req/s**.
  - `GET /api/v1/me/admit-card/file` verifies the candidate's active `ready` card and issues an **HTTP `302` redirect to a 120-second presigned S3 URL**. PDF bytes stream directly from S3/CDN without passing through Node.js or PostgreSQL.
- **Priority Isolation:** Photo updates (`q.card.urgent`) and centre cancellations (`q.card.priority`) bypass `q.card.bulk` completely so urgent single-card reissues finish in `< 1s` even while bulk runs execute.

### B. Result Day (20 Lakh Lookups in 1 Hour & 9 Lakh Notifications in 30 Minutes)
- **Result Lookups:** 2,000,000 lookups in 3,600s = **556 req/s average**, with first-5-minute peak bursts of **~2,000–3,000 req/s** (`3.5–5×` peak-to-average).
  - Served exclusively from `readmodel` (`result_lookup`, `revision_lookup`, `qr_lookup`) — `scoring` and other write-heavy services can be stopped or scaled to zero during result day without affecting lookups.
  - Because `result.revision.prepared` pre-materializes `result_lookup` before `visibleAt`, going live at the announced minute flips a single status row and checks `Clock.nowMs() >= visibleAt` in memory/Redis.
- **Notification Fanout:** 900,000 notifications within 30 minutes (1,800s = **500 notifications/sec required**):
  - **Portal (`portal`):** Bulk-inserted via `unnest` into `deliveries` as `delivered` immediately (`~5,000–10,000 rows/sec` in batches of `500`), guaranteeing **100% reach** on at least one channel (Invariant 9).
  - **WhatsApp (`whatsapp`):** Primary external channel rate-limited at `600/s` via Redis token bucket → **900,000 messages drain in 25 minutes** (`900,000 / 600 = 1,500s`) under normal vendor health.
  - **SMS Fallback (`sms`):** Rate-limited at `100/s`. Only triggered for WhatsApp failures or deliveries still unconfirmed after `60s` (`> 2%` silent drop / degraded WhatsApp). At `2%` fallback (~18,000 candidates), SMS drains in **3 minutes** (`18,000 / 100 = 180s`).

---

## 3. What Scales, What Breaks First & Queue Draining

- **What Scales Horizontally:**
  - `readmodel` & `gateway`: Stateless HTTP replicas behind a load balancer; scale linearly once backed by read replicas / Redis caching.
  - `admitcard`, `scoring`, `scanning`, `notification` workers: BullMQ partitions jobs across any number of worker containers; outbox relays self-elect one leader per service via `pg_try_advisory_lock`.
- **What Breaks First (Bottlenecks):**
  1. **Single-container Railway deployment (`supervisor`):** Running all 15 processes inside one container caps total vCPU/RAM and makes `gateway` + `readmodel` share CPU with PDF rendering (`admitcard`) if both run simultaneously.
  2. **`readmodel` Postgres connection pool (`max = 5` default):** Under >300–500 concurrent result lookups hitting uncached Postgres queries (`JOIN result_lookup` + `revision_lookup`), connection acquisition queues first, driving up p99 latency. Adding a Redis read-through cache (`result:<revisionId>:<candidateId>`, immutable per revision) + raising pool `max` + read replicas removes this ceiling.
  3. **SMS vendor ceiling (`100 req/s`):** If WhatsApp goes completely offline during peak 9L result fanout, SMS (`100/s`) becomes the bottleneck (~2.5 hours to drain 900k SMS), while `portal` remains instant.
- **How Queues Drain Safely:**
  - Every worker uses `lockDuration: 300_000`, `stalledInterval: 30_000`, and `attempts: 5` with exponential backoff (`1s, 2s, 4s, 8s, 16s`) before moving poison jobs to `q.deadletter`.
  - Vendor back-pressure (HTTP 429 or token-bucket exhaustion) reschedules `next_attempt_at` in Postgres (`deliveries` / `department_notifications`) rather than dropping jobs or spinning tight loops.
  - Note: `tools/load-test` is implemented with `autocannon` (`npm run loadtest`), though live benchmark numbers against Railway have not yet been captured.

---

## 4. How Marks and Money Stay Correct

- **Money (Invariant 1):**
  - `payment_intents.idempotency_key` (`exam_fee:<appId>`, `objection:<objId>`) prevents duplicate gateway charges.
  - `payment_events.provider_event_id` deduplicates duplicate/late callbacks; `POST /api/v1/admin/payments/reconcile` resolves gateway timeouts via status query.
  - `refunds.objection_id` unique constraint + `inbox` dedupe on `objection.upheld` guarantees upheld objections refund once.
- **Marks & Merit (Invariants 4–7):**
  - `score_facts` enforces `UNIQUE(sheet_id, key_id)` and stores `image_sha256`, `key_id`, and `outcomes` JSONB for full provenance.
  - `result_revisions` are immutable numbered snapshots (`revision_no`) with SHA/MD5 `merit_hash`; `readmodel` can drop and rebuild `result_lookup` + `merit_lookup` from `scoring` history (`POST /api/v1/admin/readmodels/rebuild`) and verify hash equality.

---

## 5. Monitoring & Alerts

- **Health & Invariants:** Poll `GET /health` per service and `GET /api/v1/admin/invariants` (checks I1–I8 across all 8 stateful services).
- **Traceability:** Every HTTP request and outbox event carries `x-trace-id` / `correlationId`, persisted to `trace_events` and queryable via `GET /api/v1/admin/traces/:traceId`.
- **Alert Thresholds:**
  - `q.deadletter` depth `> 0` or `pariksha:events:dlq` stream length `> 0` → page on-call immediately.
  - `outbox` oldest unpublished row age `> 10s` → relay stalled / DB lock issue.
  - `deliveries` pending age `> 5m` or `department_notifications` `status = 'failed'` → vendor/department outage alert.
  - `readmodel` p99 latency `> 250ms` or HTTP 5xx rate `> 0.5%`.

---

## 6. Rough Monthly Cost (Production Sizing vs. Demo)

| Component | Demo (Railway Trial / Hobby) | Production Exam Month (9L Peak) |
|---|---|---|
| App / Worker Compute | ~$5–$10/mo (single supervised container) | ~$120–$200/mo (2× gateway, 4× readmodel, autoscaled admitcard/scoring/notify workers during exam windows) |
| Managed PostgreSQL (HA + 1 read replica) | Included in Hobby trial (~235 MB used) | ~$100–$180/mo (100 GB NVMe, 16 GB RAM during peak) |
| Managed Redis | Included in Hobby trial (~41 MB used) | ~$30–$60/mo (BullMQ + Streams + ReadModel cache) |
| S3 Object Storage + Egress (~20 GB stored, ~25 GB admit card downloads) | ~$0–$2/mo (Tigris bucket) | ~$5–$15/mo |
| External Messaging (9L WhatsApp utility msgs + ~2% SMS fallback) | $0 (simulators) | Variable pass-through (~$4,500–$9,000 one-off for 9L WhatsApp + ~18k SMS in India) |
| **Total Platform Infra (excl. telco/WhatsApp pass-through)** | **~$5–$12/mo** | **~$255–$455/mo** |
