# ParikshaHub

Event-driven examination lifecycle platform for the Saptagiri State Recruitment Board — covering application intake, idempotent fee settlement, deterministic centre allocation, resilient admit-card generation with live QR verification, resumable answer-sheet ingestion, versioned scoring & shift normalisation, objection refunds, clock-gated result publication, and multi-channel notifications.

- **Live Deployment:** https://parikshahub-production-4309dad7.up.railway.app
- **Walkthrough Video:** _Add Google Drive / Loom link with view access before submitting_

## Demo Logins

| Role | Login | Password |
|---|---|---|
| Candidate | `APP-DEMO-0000001` | `candidate123` |
| Board Admin | `admin@pariksha.local` | `admin123` |
| Finance | `finance@pariksha.local` | `finance123` |
| Scanning Agency | `scanning@pariksha.local` | `scanning123` |
| Subject Expert | `expert@pariksha.local` | `expert123` |
| Recruiting Department | `dept-01@pariksha.local` | `dept123` |

## Documentation Index

| Deliverable | Path | Contents |
|---|---|---|
| Solution Document | [docs/solution.md](docs/solution.md) | Derived requirements, stakeholder conflicts & decisions, architecture diagram, service/worker boundaries, ADRs, scenario status, limitations, AI verification |
| OpenAPI Specification | [docs/openapi.yaml](docs/openapi.yaml) | Public, candidate, admin, scanning hub, webhook, and department REST API contracts |
| Event & Queue Catalogue | [docs/events.md](docs/events.md) | All 25 domain events (`v1`/`v2`), 16 BullMQ queues, retry/DLQ rules, and department HMAC signature verification |
| Operations Guide | [docs/operations.md](docs/operations.md) | Deployment topology, admit-card release & result-day scaling math, bottlenecks, queue draining, correctness controls, alerts, monthly cost |

## Architecture Summary

ParikshaHub separates **9 domain services + 1 API gateway + 5 external simulators** in a TypeScript monorepo (`packages/`, `services/`, `simulators/`, `apps/web`, `tools/`), each owning its own PostgreSQL database (`pariksha_<service>`):

- **Gateway (`:3000`):** Express proxy + static SPA host (`apps/web/dist`) propagating `x-trace-id` across every request.
- **Domain Services (`:3001`–`:3009`):** `identity`, `application`, `payment`, `allocation`, `admitcard`, `scanning`, `scoring`, `notification`, `readmodel`.
- **Simulators (`:4101`–`:4105`):** `payment-gateway`, `sms-vendor`, `whatsapp-vendor`, `scanning-hub`, `department-endpoint` with programmable fault-injection switches.
- **Shared Backbone:** Transactional **PostgreSQL Outbox** → advisory-locked **Outbox Relay** → **Redis Streams** (`pariksha:events`) → idempotent **Inbox** consumers, plus **BullMQ** priority/bulk queues and **S3-compatible object storage** (MinIO locally, Tigris on Railway) for sheet images and admit-card PDFs.

## One-Command Setup (Fresh Clone)

Requires **Docker / Docker Compose** (no local Node/Postgres/Redis required):

```bash
git clone <repo-url> && cd Algohire
cp .env.example .env
docker compose up --build
```

Once healthy, open **http://localhost:3000** (Postgres is exposed on `localhost:5433`, Redis on `6379`, MinIO on `9000` / console `9001`). The `migrate` and `seed` services automatically create all 9 per-service databases, apply SQL migrations, and seed demo data (`exam-demo`) before `app` starts.

### Local Development (without Docker for Node services)

```bash
npm install
npm run build
npm run migrate
npm run seed
npm run start        # starts gateway, 9 services, and 5 simulators via tools/supervisor
```

## Running Tests, Scenarios & Load Tests

### Unit & Property-Based Tests

```bash
npm run test:unit    # Vitest + fast-check invariant & state-machine tests
npm run typecheck    # Full monorepo build + frontend tsc --noEmit
```

### Scenario Runner

List all 18 scenarios or run a specific scenario end-to-end against a running stack:

```bash
npm run scenario -- --list
npm run scenario -- --scenario 1 --seed 42
npm run scenario -- --scenario 2 --seed 42 --scale 1000
npm run scenario -- --scenario all --seed 42
```

### Scaled-Down Load Test

```bash
npm run loadtest -- --url http://localhost:3000 --connections 10,25,50,100,200 --duration 8
```

## Scaling Workers

Each BullMQ worker queue (`q.allocation.run`, `q.card.bulk`, `q.card.priority`, `q.card.urgent`, `q.scan.ingest`, `q.scan.score`, `q.scan.rescore`, `q.notify.*`, `q.department.deliver`) runs independently against Redis and PostgreSQL with `pg_try_advisory_lock` / `FOR UPDATE SKIP LOCKED` / idempotent inbox guards:

- **Horizontal replicas:** Start additional instances of a worker service (e.g., `node services/admitcard/dist/index.js` or `docker compose up --scale app=2` when split by service role) — BullMQ partitions jobs across workers automatically, while the outbox relay elects a single advisory-lock holder per producer.
- **Stop / kill / restart resilience:** Stopping or killing `admitcard` or `scoring` mid-run leaves in-flight items recoverable via BullMQ stall detection (`stalledInterval: 30000`) and service sweepers (`card_run_items`, `scoring_runs`), while `readmodel` continues serving `GET /api/v1/me/results` and `GET /api/v1/public/verify` uninterrupted.
