import 'dotenv/config';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { Redis } from 'ioredis';
import {
  Clock,
  EventConsumer,
  acquireToken,
  appendOutbox,
  asyncHandler,
  authRequired,
  config,
  createApp,
  createDb,
  createWorker,
  databaseUrlFor,
  enqueue,
  logger,
  notFound,
  roles,
  servicePort,
  serviceUrl,
  startHttp,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import { QUEUES, type EventEnvelope } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('notification'), 10);
await waitForDb(pool);
const clock = new Clock();
const redis = new Redis(config.redisUrl);
redis.on('error', (error) => logger.warn({ err: error }, 'notification redis error'));

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { 'x-internal-token': config.internalToken } });
  if (!response.ok) throw new Error(`internal request failed ${response.status}: ${url}`);
  return (await response.json()) as T;
}

function signBody(secret: string, raw: string, timestamp: number): string {
  const signature = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function verifyBody(secret: string, raw: Buffer, header: string): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((part) => part.split('=') as [string, string])
  );
  if (!parts.t || !parts.v1) return false;
  const expected = createHmac('sha256', secret)
    .update(`${parts.t}.${raw.toString('utf8')}`)
    .digest('hex');
  return (
    expected.length === parts.v1.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1))
  );
}

interface Entry {
  candidateId: string;
  rank: number;
  normalised: number;
  selected: boolean;
  postId: string;
  departmentId: string | null;
  applicationNo: string;
  name: string;
}

async function fetchEntries(revisionId: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  let cursor = -1;
  for (;;) {
    const page = await fetchJson<{ entries: Entry[]; nextCursor: number | null }>(
      `${serviceUrl('scoring')}/internal/result-revisions/${revisionId}/entries?cursor=${cursor}&limit=5000`
    );
    entries.push(...page.entries);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return entries;
}

async function processFanout(data: {
  revisionId: string;
  examId: string;
  revisionNo: number;
  visibleAt: string;
  reason: string;
}): Promise<void> {
  const entries = await fetchEntries(data.revisionId);
  if (entries.length === 0) return;
  const contactChunks: string[][] = [];
  for (let i = 0; i < entries.length; i += 200) {
    contactChunks.push(entries.slice(i, i + 200).map((e) => e.candidateId));
  }
  const contacts = new Map<string, { phone?: string | null; name?: string }>();
  for (const ids of contactChunks) {
    const response = await fetchJson<{
      contacts: Array<{ candidateId: string; phone: string | null; name: string }>;
    }>(`${serviceUrl('identity')}/internal/candidates/contacts/by-ids?ids=${ids.join(',')}`);
    for (const contact of response.contacts) contacts.set(contact.candidateId, contact);
  }

  const link = `${config.publicBaseUrl.replace(/\/$/, '')}/candidate/results`;
  for (let i = 0; i < entries.length; i += 500) {
    const batch = entries.slice(i, i + 500);
    const notifIds = batch.map(() => randomUUID());
    const candidateIds = batch.map((e) => e.candidateId);
    const payloads = batch.map((entry) =>
      JSON.stringify({
        revisionId: data.revisionId,
        revisionNo: data.revisionNo,
        rank: entry.rank,
        normalised: entry.normalised,
        selected: entry.selected,
        postId: entry.postId,
        link,
      })
    );
    const inserted = await pool.query<{ id: string; candidate_id: string }>(
      `INSERT INTO notifications
         (id, candidate_id, kind, subject_id, revision_id, visible_at, payload)
       SELECT u.id, u.candidate_id, 'result_published', $1, $1, $2, u.payload::jsonb
         FROM unnest($3::uuid[], $4::uuid[], $5::text[]) AS u(id, candidate_id, payload)
       ON CONFLICT (candidate_id, kind, subject_id, revision_id) DO NOTHING
       RETURNING id, candidate_id`,
      [data.revisionId, data.visibleAt, notifIds, candidateIds, payloads]
    );
    if (inserted.rows.length > 0) {
      await pool.query(
        `INSERT INTO deliveries
           (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at, delivered_at, destination)
         SELECT u.id, u.notification_id, u.candidate_id, 'portal', u.dedupe_key, 'delivered', now(), now(), NULL
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[]) AS u(id, notification_id, candidate_id, dedupe_key)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          inserted.rows.map(() => randomUUID()),
          inserted.rows.map((r) => r.id),
          inserted.rows.map((r) => r.candidate_id),
          inserted.rows.map((r) => `${r.id}:portal`),
        ]
      );
      const withPhone = inserted.rows
        .map((r) => ({ row: r, phone: contacts.get(r.candidate_id)?.phone ?? null }))
        .filter((x): x is { row: { id: string; candidate_id: string }; phone: string } => Boolean(x.phone));
      if (withPhone.length > 0) {
        await pool.query(
          `INSERT INTO deliveries
             (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at, destination)
           SELECT u.id, u.notification_id, u.candidate_id, 'whatsapp', u.dedupe_key, 'pending', $1, u.destination
             FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[])
               AS u(id, notification_id, candidate_id, dedupe_key, destination)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            data.visibleAt,
            withPhone.map(() => randomUUID()),
            withPhone.map((x) => x.row.id),
            withPhone.map((x) => x.row.candidate_id),
            withPhone.map((x) => `${x.row.id}:whatsapp`),
            withPhone.map((x) => x.phone),
          ]
        );
      }
    }
  }

  const byDepartment = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (!entry.selected || !entry.departmentId) continue;
    const list = byDepartment.get(entry.departmentId) ?? [];
    list.push(entry);
    byDepartment.set(entry.departmentId, list);
  }
  for (const [departmentId, selected] of byDepartment) {
    const payload = {
      revisionId: data.revisionId,
      revisionNo: data.revisionNo,
      reason: data.reason,
      candidates: selected.map((entry) => ({
        applicationNo: entry.applicationNo,
        name: entry.name,
        rank: entry.rank,
        normalised: entry.normalised,
        postId: entry.postId,
        selected: entry.selected,
      })),
    };
    const raw = JSON.stringify(payload);
    const signature = signBody(config.departmentWebhookSecret, raw, Math.floor(Date.now() / 1000));
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO department_notifications
         (id, department_id, kind, revision_id, payload, signature)
       VALUES ($1,$2,'result_published',$3,$4,$5)
       ON CONFLICT (department_id, kind, revision_id) DO NOTHING
       RETURNING id`,
      [randomUUID(), departmentId, data.revisionId, JSON.stringify(payload), signature]
    );
    if (inserted.rows[0]) {
      await enqueue(
        QUEUES.departmentDeliver,
        'deliver',
        { departmentNotificationId: inserted.rows[0].id },
        { jobId: `dept-${inserted.rows[0].id}` }
      );
    }
  }
  logger.info({ revisionId: data.revisionId, entries: entries.length }, 'notification fanout complete');
}

async function createCentreNotifications(payload: {
  examId: string;
  centreId: string;
  candidates: Array<{ candidateId: string }>;
}): Promise<void> {
  if (payload.candidates.length === 0) return;
  const ids = payload.candidates.map((c) => c.candidateId);
  const contacts = await fetchJson<{
    contacts: Array<{ candidateId: string; phone: string | null; name: string }>;
  }>(`${serviceUrl('identity')}/internal/candidates/contacts/by-ids?ids=${ids.join(',')}`);
  const byId = new Map(contacts.contacts.map((c) => [c.candidateId, c]));
  const visibleAt = await clock.nowIso();
  const payloadJson = JSON.stringify({
    centreId: payload.centreId,
    message: 'Your exam centre was cancelled. Your admit card has been reissued.',
  });
  const inserted = await pool.query<{ id: string; candidate_id: string }>(
    `INSERT INTO notifications
       (id, candidate_id, kind, subject_id, revision_id, visible_at, payload)
     SELECT u.id, u.candidate_id, 'centre_reallocated', $1, '00000000-0000-0000-0000-000000000000', $2, $3::jsonb
       FROM unnest($4::uuid[], $5::uuid[]) AS u(id, candidate_id)
     ON CONFLICT (candidate_id, kind, subject_id, revision_id) DO NOTHING
     RETURNING id, candidate_id`,
    [
      payload.centreId,
      visibleAt,
      payloadJson,
      payload.candidates.map(() => randomUUID()),
      payload.candidates.map((c) => c.candidateId),
    ]
  );
  if (inserted.rows.length > 0) {
    await pool.query(
      `INSERT INTO deliveries
         (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at, delivered_at, destination)
       SELECT u.id, u.notification_id, u.candidate_id, 'portal', u.dedupe_key, 'delivered', now(), now(), NULL
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[]) AS u(id, notification_id, candidate_id, dedupe_key)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        inserted.rows.map(() => randomUUID()),
        inserted.rows.map((r) => r.id),
        inserted.rows.map((r) => r.candidate_id),
        inserted.rows.map((r) => `${r.id}:portal`),
      ]
    );
    const withPhone = inserted.rows
      .map((r) => ({ row: r, phone: byId.get(r.candidate_id)?.phone ?? null }))
      .filter((x): x is { row: { id: string; candidate_id: string }; phone: string } => Boolean(x.phone));
    if (withPhone.length > 0) {
      await pool.query(
        `INSERT INTO deliveries
           (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at, destination)
         SELECT u.id, u.notification_id, u.candidate_id, 'whatsapp', u.dedupe_key, 'pending', $1, u.destination
           FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[])
             AS u(id, notification_id, candidate_id, dedupe_key, destination)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          visibleAt,
          withPhone.map(() => randomUUID()),
          withPhone.map((x) => x.row.id),
          withPhone.map((x) => x.row.candidate_id),
          withPhone.map((x) => `${x.row.id}:whatsapp`),
          withPhone.map((x) => x.phone),
        ]
      );
    }
  }
}

async function sendToVendor(
  channel: 'sms' | 'whatsapp',
  delivery: {
    id: string;
    notification_id: string;
    candidate_id: string;
    attempts: number;
  }
): Promise<void> {
  const notification = await pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM notifications WHERE id = $1`,
    [delivery.notification_id]
  );
  const destination = await pool.query<{ destination: string | null }>(
    `SELECT destination FROM deliveries WHERE id = $1`,
    [delivery.id]
  );
  const phone = destination.rows[0]?.destination;
  if (!phone) {
    await pool.query(
      `UPDATE deliveries SET status = 'failed', last_error = 'no phone', updated_at = now() WHERE id = $1`,
      [delivery.id]
    );
    return;
  }
  const rate =
    channel === 'sms' ? config.simulator.smsRatePerSec : config.simulator.whatsappRatePerSec;
  const allowed = await acquireToken(redis, channel, rate, Math.max(1, Math.ceil(rate / 10)));
  if (!allowed) {
    await pool.query(
      `UPDATE deliveries SET status = 'pending', next_attempt_at = now() + interval '250 milliseconds', updated_at = now()
        WHERE id = $1`,
      [delivery.id]
    );
    return;
  }
  const base =
    channel === 'sms' ? config.simulator.smsUrl : config.simulator.whatsappUrl;
  const message =
    channel === 'sms'
      ? `ParikshaHub: result published. View your result at ${config.publicBaseUrl}/candidate/results`
      : `Your result is published. Rank ${notification.rows[0]?.payload?.rank ?? '-'}. View: ${config.publicBaseUrl}/candidate/results`;
  try {
    const response = await fetch(`${base}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: delivery.id,
        to: phone,
        message,
        callbackUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/api/v1/webhooks/${channel}`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      status?: string;
      providerMessageId?: string;
    };
    if (response.ok && body.status === 'accepted') {
      await pool.query(
        `UPDATE deliveries
            SET status = 'accepted', attempts = attempts + 1, provider_message_id = $2, updated_at = now()
          WHERE id = $1`,
        [delivery.id, body.providerMessageId ?? null]
      );
      return;
    }
    throw new Error(`vendor status ${response.status} ${body.status ?? ''}`);
  } catch (error) {
    const attempts = delivery.attempts + 1;
    const failed = attempts >= 3;
    await pool.query(
      `UPDATE deliveries
          SET status = $2, attempts = $3, last_error = $4, updated_at = now(),
              next_attempt_at = now() + ($5 || ' milliseconds')::interval
        WHERE id = $1`,
      [delivery.id, failed ? 'failed' : 'pending', attempts, String(error), Math.min(30_000, 1000 * attempts * attempts)]
    );
    if (failed && channel === 'whatsapp') {
      await ensureSmsFallback(delivery.notification_id, delivery.candidate_id);
    }
  }
}

async function ensureSmsFallback(notificationId: string, candidateId: string): Promise<void> {
  const existing = await pool.query(
    `SELECT 1 FROM deliveries WHERE notification_id = $1 AND channel = 'sms' LIMIT 1`,
    [notificationId]
  );
  if (existing.rows[0]) return;
  await pool.query(
    `INSERT INTO deliveries
       (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at)
     VALUES ($1,$2,$3,'sms',$4,'pending',now())
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [randomUUID(), notificationId, candidateId, `${notificationId}:sms`]
  );
}

async function pollDeliveries(): Promise<void> {
  const claimed = await pool.query<{
    id: string;
    notification_id: string;
    candidate_id: string;
    channel: string;
    attempts: number;
  }>(
    `UPDATE deliveries SET status = 'sending', updated_at = now()
      WHERE id IN (
        SELECT id FROM deliveries
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         LIMIT 200
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, notification_id, candidate_id, channel, attempts`
  );
  for (let i = 0; i < claimed.rows.length; i += 20) {
    await Promise.all(
      claimed.rows.slice(i, i + 20).map(async (delivery) => {
        if (delivery.channel === 'portal') {
          await pool.query(
            `UPDATE deliveries SET status = 'delivered', delivered_at = now(), updated_at = now() WHERE id = $1`,
            [delivery.id]
          );
        } else if (delivery.channel === 'sms' || delivery.channel === 'whatsapp') {
          await sendToVendor(delivery.channel, delivery);
        } else {
          await pool.query(
            `UPDATE deliveries SET status = 'failed', last_error = 'unknown channel', updated_at = now() WHERE id = $1`,
            [delivery.id]
          );
        }
      })
    );
  }
  await pool.query(
    `UPDATE deliveries SET status = 'pending', updated_at = now()
      WHERE status = 'sending' AND updated_at < now() - interval '2 minutes'`
  );
  await pool.query(
    `INSERT INTO deliveries (id, notification_id, candidate_id, channel, dedupe_key, status, next_attempt_at, destination)
     SELECT gen_random_uuid(), d.notification_id, d.candidate_id, 'sms', d.notification_id || ':sms', 'pending', now(), d.destination
       FROM deliveries d
      WHERE d.channel = 'whatsapp'
        AND d.status IN ('accepted','failed')
        AND d.delivered_at IS NULL
        AND d.created_at < now() - interval '60 seconds'
        AND NOT EXISTS (
          SELECT 1 FROM deliveries s WHERE s.notification_id = d.notification_id AND s.channel = 'sms'
        )
     ON CONFLICT (dedupe_key) DO NOTHING`
  );
}

async function deliverDepartment(id: string): Promise<void> {
  const result = await pool.query(
    `SELECT * FROM department_notifications WHERE id = $1`,
    [id]
  );
  const row = result.rows[0];
  if (!row || row.status === 'delivered') return;
  const department = await pool.query(`SELECT * FROM departments WHERE id = $1`, [row.department_id]);
  if (!department.rows[0]?.endpoint_url) {
    await pool.query(`UPDATE department_notifications SET status = 'failed' WHERE id = $1`, [id]);
    return;
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(row.payload);
  const signature = signBody(department.rows[0].secret, raw, timestamp);
  try {
    const response = await fetch(department.rows[0].endpoint_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pariksha-event': 'result.published',
        'x-pariksha-timestamp': String(timestamp),
        'x-pariksha-signature': signature,
      },
      body: raw,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`department returned ${response.status}`);
    await pool.query(
      `UPDATE department_notifications SET status = 'delivered', delivered_at = now(), attempts = attempts + 1
        WHERE id = $1`,
      [id]
    );
  } catch (error) {
    const attempts = row.attempts + 1;
    const failed = attempts >= 8;
    await pool.query(
      `UPDATE department_notifications
          SET status = $2, attempts = $3, next_attempt_at = now() + ($4 || ' seconds')::interval
        WHERE id = $1`,
      [id, failed ? 'failed' : 'pending', attempts, Math.min(3600, 2 ** attempts)]
    );
    throw error;
  }
}

const router = Router();

router.get(
  '/api/v1/me/notifications',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT n.id, n.kind, n.payload, n.created_at,
              json_agg(json_build_object('channel', d.channel, 'status', d.status, 'deliveredAt', d.delivered_at)
                       ORDER BY d.channel) AS deliveries
         FROM notifications n JOIN deliveries d ON d.notification_id = n.id
        WHERE n.candidate_id = $1
        GROUP BY n.id ORDER BY n.created_at DESC LIMIT 100`,
      [req.auth!.sub]
    );
    res.json({ notifications: result.rows });
  })
);

router.get(
  '/api/v1/departments/me/events',
  authRequired,
  roles('department'),
  asyncHandler(async (req, res) => {
    const departmentId = req.auth!.departmentId;
    if (!departmentId) throw notFound('Department not set');
    const after = String(req.query.after ?? '1970-01-01T00:00:00.000Z');
    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    const result = await pool.query(
      `SELECT id, kind, revision_id, payload, signature, status, created_at, delivered_at
         FROM department_notifications
        WHERE department_id = $1 AND created_at > $2
        ORDER BY created_at ASC LIMIT $3`,
      [departmentId, after, limit]
    );
    res.json({ events: result.rows, next: result.rows.at(-1)?.created_at ?? after });
  })
);

router.get(
  '/api/v1/departments/me/selected',
  authRequired,
  roles('department'),
  asyncHandler(async (req, res) => {
    const departmentId = req.auth!.departmentId;
    const result = await pool.query(
      `SELECT payload, created_at FROM department_notifications
        WHERE department_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [departmentId]
    );
    res.json({ latest: result.rows[0] ?? null });
  })
);

router.get(
  '/api/v1/admin/notifications',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const revisionId = String(req.query.revisionId ?? '');
    const result = await pool.query(
      `SELECT n.kind, count(*)::int AS notifications,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM deliveries d WHERE d.notification_id = n.id AND d.status IN ('delivered','accepted')
              ))::int AS reached
         FROM notifications n WHERE ($1 = '' OR n.revision_id = $1::uuid)
        GROUP BY n.kind`,
      [revisionId || null]
    );
    res.json({ stats: result.rows });
  })
);

router.post(
  '/api/v1/admin/departments/retry',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const revisionId = String(req.body?.revisionId ?? '');
    const rows = await pool.query<{ id: string }>(
      `SELECT id FROM department_notifications
        WHERE status IN ('pending','failed')
          AND ($1 = '' OR revision_id = $1::uuid)
        ORDER BY created_at LIMIT 200`,
      [revisionId]
    );
    for (const row of rows.rows) {
      await pool.query(
        `UPDATE department_notifications SET status = 'pending', next_attempt_at = now() WHERE id = $1`,
        [row.id]
      );
      await enqueue(QUEUES.departmentDeliver, 'deliver', { departmentNotificationId: row.id });
    }
    res.json({ retried: rows.rows.length });
  })
);

router.post(
  '/api/v1/admin/departments/:id/test',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const departmentId = String(req.params.id);
    const payload = { test: true, message: 'ParikshaHub department delivery test', at: new Date().toISOString() };
    const raw = JSON.stringify(payload);
    const signature = signBody(config.departmentWebhookSecret, raw, Math.floor(Date.now() / 1000));
    const id = randomUUID();
    await pool.query(
      `INSERT INTO department_notifications (id, department_id, kind, revision_id, payload, signature)
       VALUES ($1,$2,'test',$3,$4,$5)
       ON CONFLICT (department_id, kind, revision_id) DO NOTHING`,
      [id, departmentId, '00000000-0000-0000-0000-000000000000', JSON.stringify(payload), signature]
    );
    await enqueue(QUEUES.departmentDeliver, 'deliver', { departmentNotificationId: id });
    res.status(202).json({ id });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const unreached = await pool.query(
      `SELECT count(*)::int AS count FROM notifications n
        WHERE NOT EXISTS (
          SELECT 1 FROM deliveries d WHERE d.notification_id = n.id AND d.status IN ('delivered','accepted')
        )`
    );
    const duplicates = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT notification_id, channel FROM deliveries GROUP BY notification_id, channel HAVING count(*) > 1
       ) x`
    );
    res.json({
      ok: unreached.rows[0].count === 0 && duplicates.rows[0].count === 0,
      checks: [
        { name: 'I9_every_candidate_reached', ok: unreached.rows[0].count === 0, violations: unreached.rows[0].count },
        { name: 'I9_no_duplicate_channel', ok: duplicates.rows[0].count === 0, violations: duplicates.rows[0].count },
      ],
    });
  })
);

const app = createApp({
  name: 'notification',
  pool,
  routes: router,
  rawRoutes: [
    {
      path: '/api/v1/webhooks/sms',
      handler: async (req, res) => {
        const raw = req.body as Buffer;
        if (!verifyBody(config.smsWebhookSecret, raw, req.header('x-vendor-signature') ?? '')) {
          res.status(401).json({ error: 'bad signature' });
          return;
        }
        const event = JSON.parse(raw.toString('utf8')) as { messageId: string; status: string };
        if (event.status === 'delivered') {
          await pool.query(
            `UPDATE deliveries SET status = 'delivered', delivered_at = now(), updated_at = now()
              WHERE id = $1`,
            [event.messageId]
          );
        }
        res.json({ ok: true });
      },
    },
    {
      path: '/api/v1/webhooks/whatsapp',
      handler: async (req, res) => {
        const raw = req.body as Buffer;
        if (!verifyBody(config.whatsappWebhookSecret, raw, req.header('x-vendor-signature') ?? '')) {
          res.status(401).json({ error: 'bad signature' });
          return;
        }
        const event = JSON.parse(raw.toString('utf8')) as { messageId: string; status: string };
        if (event.status === 'delivered') {
          await pool.query(
            `UPDATE deliveries SET status = 'delivered', delivered_at = now(), updated_at = now()
              WHERE id = $1`,
            [event.messageId]
          );
        }
        res.json({ ok: true });
      },
    },
  ],
});
const server = startHttp(app, servicePort('notification'), 'notification');

const fanoutWorker = createWorker(
  QUEUES.notifyFanout,
  async (job) => {
    await processFanout(job.data as {
      revisionId: string;
      examId: string;
      revisionNo: number;
      visibleAt: string;
      reason: string;
    });
  },
  { concurrency: 1 }
);
const departmentWorker = createWorker(
  QUEUES.departmentDeliver,
  async (job) => {
    await deliverDepartment((job.data as { departmentNotificationId: string }).departmentNotificationId);
  },
  { concurrency: 20 }
);

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:notification',
  consumer: 'notification-1',
  handlers: {
    'result.revision.published': async (event: EventEnvelope) => {
      const payload = event.payload as {
        revisionId: string;
        examId: string;
        revisionNo: number;
        visibleAt: string;
        reason: string;
      };
      await enqueue(
        QUEUES.notifyFanout,
        'fanout',
        {
          revisionId: payload.revisionId,
          examId: payload.examId,
          revisionNo: payload.revisionNo,
          visibleAt: payload.visibleAt,
          reason: payload.reason,
        },
        { jobId: `fanout-${payload.revisionId}` }
      );
    },
    'centre.reallocated': async (event: EventEnvelope) => {
      await createCentreNotifications(
        event.payload as { examId: string; centreId: string; candidates: Array<{ candidateId: string }> }
      );
    },
  },
});
await consumer.start();

const deliveryTimer = setInterval(() => void pollDeliveries(), 1000);
deliveryTimer.unref();

async function shutdown(): Promise<void> {
  logger.info('notification shutting down');
  clearInterval(deliveryTimer);
  await Promise.all([fanoutWorker.close(), departmentWorker.close()]);
  await consumer.stop();
  await server.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
