# ParikshaHub Event & Queue Catalogue

All inter-service domain communication flows through a **transactional PostgreSQL outbox** (`outbox` table inside each producer's database) relayed via an advisory-locked singleton relay onto **Redis Streams** (`pariksha:events`), with dead-lettering to `pariksha:events:dlq` and consumer-side deduplication via the `inbox` table (`(consumer, event_id)`). Long-running, rate-limited, and priority-separated background jobs run on **BullMQ** queues backed by Redis.

---

## 1. Event Envelope Schema (`v1` / `v2`)

Every message on `pariksha:events` has field `event` containing a JSON-encoded `EventEnvelope`:

```json
{
  "id": "evt_01J...",
  "type": "result.revision.published",
  "version": 2,
  "occurredAt": "2026-12-05T14:30:00.000Z",
  "producer": "scoring",
  "aggregateType": "result_revision",
  "aggregateId": "uuid",
  "correlationId": "trace-uuid",
  "causationId": "optional-parent-id",
  "traceparent": "00-<32hex>-<16hex>-01",
  "payload": {}
}
```

### Consumer Deduplication & Versioning Rules
- **Idempotent Inbox (`packages/platform/src/inbox.ts`):** Every consumer records `(${group}:${event.type}:v${event.version}, event.id)` inside the same PostgreSQL transaction as its state update (`ON CONFLICT DO NOTHING`). Duplicate deliveries, reclaims (`XAUTOCLAIM` after `60_000 ms`), and retries never re-apply side effects.
- **Retry & Dead-Letter Policy (`packages/platform/src/streams.ts`):** Failed handlers retry up to **5 attempts** per consumer; on the 5th failure, the raw envelope + `reason`, `source`, and `group` are written to `pariksha:events:dlq` (`MAXLEN ~ 100000`) and acknowledged (`XACK`) so head-of-line poison events do not block the stream.
- **Schema Evolution (`v1` & `v2` side-by-side):** Consumers treat additive fields (`changedCandidates`, `selectionCount` in `result.revision.published` v2) as optional so v1 and v2 producers/consumers coexist without breaking.

---

## 2. Complete Event Catalogue (25 Events)

Defined in [`packages/contracts/src/events.ts`](../packages/contracts/src/events.ts).

| # | Event Type | Versions | Producer | Consumer Groups | Aggregate | Payload Fields & Purpose |
|---|---|---|---|---|---|---|
| 1 | `candidate.registered` | `1` | `identity` | `application`, `notification` | `candidate` | `{ candidateId, applicationNo, name, phone, email? }` — candidate account created |
| 2 | `application.submitted` | `1` | `application` | `payment`, `notification` | `application` | `{ applicationId, candidateId, examId, applicationNo, postId, submittedAtUs, districtPreferences, accessibility, scribe }` |
| 3 | `application.confirmed` | `1` | `application` | `allocation`, `readmodel` | `application` | `{ applicationId, candidateId, examId, applicationNo, confirmationSeq, postId, districtPreferences, accessibility, scribe, dob }` |
| 4 | `application.withdrawn` | `1` | `application` | `allocation`, `admitcard`, `scoring` | `application` | `{ applicationId, candidateId, examId, reason }` — invalidates seat & card |
| 5 | `application.photo.changed` | `1` | `application` | `admitcard` (`cg:admitcard`) | `application` | `{ applicationId, candidateId, examId, photoKey, photoHash }` — triggers urgent card reissue |
| 6 | `payment.succeeded` | `1` | `payment` | `application` (`cg:application`), `scoring` (`cg:scoring`), `notification` | `payment_intent` | `{ paymentId, intentId, applicationId, candidateId, purpose, subjectId?, amountPaise, providerPaymentId, providerEventId }` |
| 7 | `payment.failed` | `1` | `payment` | `application` | `payment_intent` | `{ intentId, applicationId, candidateId, purpose, subjectId?, reason }` |
| 8 | `payment.refunded` | `1` | `payment` | `scoring`, `notification` | `refund` | `{ refundId, paymentId, candidateId, objectionId, amountPaise }` |
| 9 | `allocation.run.completed` | `1` | `allocation` | `admitcard`, `readmodel` | `allocation_run` | `{ runId, examId, allocated, unallocated, checksum, inputHash }` |
| 10 | `centre.cancelled` | `1` | `allocation` | `allocation`, `admitcard`, `notification` | `centre` | `{ examId, centreId, shiftId, reason, affected }` |
| 11 | `centre.reallocated` | `1` | `allocation` | `admitcard` (`cg:admitcard`), `notification` (`cg:notification`) | `centre` | `{ examId, centreId, moved, unplaced, candidates: [{ candidateId, oldCardId? }] }` |
| 12 | `admit_card.batch.generated` | `1` | `admitcard` | `readmodel` (`cg:readmodel`), `notification` | `card_run` | `{ runId, examId, count, cards: [{ cardId, candidateId, version, objectKey, centreId, shiftId, photoHash }] }` |
| 13 | `admit_card.reissued` | `1` | `admitcard` | `readmodel` (`cg:readmodel`), `notification` | `admit_card` | `{ cardId, oldCardId?, candidateId, examId, version, objectKey, reason }` |
| 14 | `admit_card.invalidated` | `1` | `admitcard` | `readmodel` (`cg:readmodel`) | `admit_card` | `{ cardId, candidateId, examId, reason }` — marks QR invalid in `qr_lookup` |
| 15 | `scan.batch.completed` | `1` | `scanning` | `scoring` (`cg:scoring`) | `scan_batch` | `{ batchId, hubId, examId, centreId, shiftId, sheetIds, count, needsReview, corrupt }` |
| 16 | `sheet.review.required` | `1` | `scanning` | `notification` | `sheet` | `{ sheetId, batchId, candidateId, reason }` |
| 17 | `sheet.resolved` | `1` | `scanning` | `scoring` (`cg:scoring`) | `sheet` | `{ sheetId, candidateId, resolvedBy }` — queues rescore for manual review resolution |
| 18 | `attendance.recorded` | `1` | `scanning` | `scoring` (`cg:scoring`) | `attendance` | `{ centreId, shiftId, records: [{ candidateId, status, effectiveAt, sourceSeq }] }` |
| 19 | `scoring.key_release.activated` | `1` | `scoring` | `scoring` | `key_release` | `{ releaseId, examId, versionNo, reason, keys: [{ shiftId, keyId, items }] }` |
| 20 | `scoring.run.completed` | `1` | `scoring` | `scoring`, `readmodel` | `scoring_run` | `{ runId, examId, keyReleaseId, scored, skipped, checksum, reason }` |
| 21 | `scoring.normalisation.activated` | `1` | `scoring` | `scoring`, `readmodel` | `normalisation` | `{ normalisationId, examId, keyReleaseId, versionNo, stats, reason }` |
| 22 | `objection.upheld` | `1` | `scoring` | `payment` (`cg:payment`), `notification` | `objection` | `{ objectionId, candidateId, examId, shiftId, questionNo, keyId, reason }` — triggers idempotent refund |
| 23 | `result.revision.prepared` | `1` | `scoring` | `readmodel` (`cg:readmodel`) | `result_revision` | `{ revisionId, examId, revisionNo, visibleAt, meritHash, totalCandidates }` — pre-projects read model before `visibleAt` |
| 24 | `result.revision.published` | `1`, `2` | `scoring` | `notification` (`cg:notification`), `readmodel` (`cg:readmodel`) | `result_revision` | v1: `{ revisionId, examId, revisionNo, visibleAt, meritHash, totalCandidates, reason }`; v2 adds `{ changedCandidates?, selectionCount? }` |
| 25 | `result.selection.changed` | `1` | `scoring` | `notification` | `result_revision` | `{ revisionId, examId, revisionNo, departmentIds, changedCandidates }` |

---

## 3. BullMQ Queue Catalogue (16 Queues)

Defined in [`packages/contracts/src/queues.ts`](../packages/contracts/src/queues.ts) and [`packages/platform/src/queues.ts`](../packages/platform/src/queues.ts).

Default BullMQ job options: `attempts: 5`, `backoff: { type: 'exponential', delay: 1000 }`, `lockDuration: 300000`, `stalledInterval: 30000`, `maxStalledCount: 3`. Jobs exhausting 5 attempts are forwarded to `q.deadletter` (`jobId: dl-<queue>-<id>`).

| Queue Name | Producer | Worker Service | Concurrency | Payload Shape | Retry / Priority / Notes |
|---|---|---|---|---|---|
| `q.allocation.run` | `allocation` | `allocation` | `1` | `{ runId }` | Single-writer deterministic allocation run per job |
| `q.card.bulk` | `admitcard` | `admitcard` | `4` | `{ runId, examId, candidateIds, kind: 'bulk' }` | Bulk 20-candidate batches; chunked concurrency inside batch |
| `q.card.priority` | `admitcard` | `admitcard` | `4` | `{ runId, examId, candidateIds, kind: 'priority' }` | Reissue queue for centre cancellations (`centre.reallocated`) |
| `q.card.urgent` | `admitcard` | `admitcard` | `4` | `{ candidateId, reason, traceId? }` | Jumps ahead of bulk run on `application.photo.changed` |
| `q.scan.ingest` | `scanning` | `scanning` | `4` | `{ batchId }` | Validates uploaded images, flags `corrupt` / `needs_review` |
| `q.scan.score` | `scoring` | `scoring` | `4` | `{ examId, keyReleaseId, sheetIds, runId }` | Batch scoring (up to 500 sheets/job) |
| `q.scan.rescore` | `scoring` | `scoring` | `4` | `{ runId, examId, keyReleaseId, sheetIds }` | Triggered on revised key release or manual sheet resolution |
| `q.notify.fanout` | `notification` | `notification` | `2` | `{ revisionId, examId, revisionNo, visibleAt, reason }` | Bulk-inserts `notifications`, `portal` (delivered), `whatsapp` (pending), and `department_notifications` |
| `q.notify.whatsapp` | `notification` | `notification` | poller + token bucket | `{ deliveryId }` | Rate-limited via Redis token bucket (`SIM_WHATSAPP_RATE_PER_SEC`, default 600/s) |
| `q.notify.sms` | `notification` | `notification` | poller + token bucket | `{ deliveryId }` | Fallback rate-limited (`SIM_SMS_RATE_PER_SEC`, default 100/s) after WhatsApp failure or >60s unconfirmed receipt |
| `q.notify.portal` | `notification` | `notification` | inline / poller | `{ deliveryId }` | Always written synchronously so every candidate has at least one reached channel |
| `q.notify.fallback` | `notification` | `notification` | SQL sweeper (`1s`) | — | Moves unconfirmed WhatsApp deliveries (`>60s`, `delivered_at IS NULL`) to SMS |
| `q.department.deliver` | `notification` | `notification` | `4` | `{ departmentNotificationId }` | Up to 8 exponential backoff retries (`min(3600s, 2^attempts)`); pull feed always available at `/api/v1/departments/me/events` |
| `q.publication.run` | `scoring` | `scoring` | — | `{ revisionId }` | Reserved for scheduled publication workflows |
| `q.projection.rebuild` | `readmodel` | `readmodel` | — | `{ projection, revisionId? }` | Reserved for async projection rebuilds |
| `q.deadletter` | Any `createWorker` | Ops / inspection | — | `{ sourceQueue, jobId, name, data, error }` | Terminal quarantine after 5 BullMQ failures |

---

## 4. How a Department Verifies a Notification

When ParikshaHub pushes a `POST` webhook to a department's `endpoint_url`, it includes:

- `Content-Type: application/json`
- `x-pariksha-event: result.published`
- `x-pariksha-timestamp: <unix-epoch-seconds>`
- `x-pariksha-signature: t=<unix-epoch-seconds>,v1=<hex-hmac-sha256>`

The signature is computed over `${timestamp}.${rawBody}` using the department's shared secret (`departments.secret`, default `DEPARTMENT_WEBHOOK_SECRET` in demo seed):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyParikshaWebhook(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string,
  maxAgeSeconds = 300
): boolean {
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((kv) => kv.split('=') as [string, string])
  );
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t)) > maxAgeSeconds) {
    return false; // reject replayed old timestamps
  }
  const expected = createHmac('sha256', secret)
    .update(`${parts.t}.${rawBody.toString('utf8')}`)
    .digest('hex');
  return (
    expected.length === parts.v1.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1))
  );
}
```

If a department's endpoint is offline during publication (even for a day), ParikshaHub retains the payload and signed signature in `department_notifications`, retries delivery with backoff, and exposes the pull feed `GET /api/v1/departments/me/events` (and `GET /api/v1/departments/me/selected`) authenticated via the department's JWT.
