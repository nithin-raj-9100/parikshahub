import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Router } from 'express';
import {
  Clock,
  EventConsumer,
  ObjectStore,
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
  conflict,
  config,
  createApp,
  createDb,
  databaseUrlFor,
  logger,
  notFound,
  roles,
  servicePort,
  startHttp,
  startOutboxRelay,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import type { ApplicationConfirmedPayload, EventEnvelope } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('application'));
await waitForDb(pool);
const clock = new Clock();
const store = new ObjectStore();

interface ApplicationRow {
  id: string;
  candidate_id: string;
  exam_id: string;
  application_no: string;
  post_id: string;
  department_id: string | null;
  name: string;
  dob: string;
  phone: string | null;
  status: string;
  fee_status: string;
  waiver_status: string;
  accessibility: string;
  scribe: boolean;
  photo_key: string | null;
  photo_hash: string | null;
  submitted_at_us: string | null;
  confirmation_seq: string | null;
  created_at: string;
  updated_at: string;
}

async function loadApplication(applicationId: string): Promise<ApplicationRow | null> {
  const result = await pool.query<ApplicationRow>('SELECT * FROM applications WHERE id = $1', [
    applicationId,
  ]);
  return result.rows[0] ?? null;
}

async function loadPreferences(applicationId: string): Promise<string[]> {
  const result = await pool.query<{ district_id: string }>(
    'SELECT district_id FROM application_preferences WHERE application_id = $1 ORDER BY rank',
    [applicationId]
  );
  return result.rows.map((r) => r.district_id);
}

async function myApplication(candidateId: string): Promise<ApplicationRow | null> {
  const result = await pool.query<ApplicationRow>(
    'SELECT * FROM applications WHERE candidate_id = $1 ORDER BY created_at DESC LIMIT 1',
    [candidateId]
  );
  return result.rows[0] ?? null;
}

async function confirmApplication(
  client: import('pg').PoolClient,
  application: ApplicationRow,
  reason: 'payment' | 'waiver'
): Promise<ApplicationConfirmedPayload | null> {
  if (application.status === 'confirmed' || application.status === 'withdrawn') return null;
  const seqResult = await client.query<{ seq: string }>(
    `SELECT nextval('application_confirmation_seq')::text AS seq`
  );
  const seq = Number(seqResult.rows[0].seq);
  await client.query(
    `UPDATE applications
        SET status = 'confirmed', fee_status = $2, waiver_status = $3,
            confirmation_seq = $4, updated_at = now()
      WHERE id = $1`,
    [
      application.id,
      reason === 'waiver' ? 'waived' : 'paid',
      reason === 'waiver' ? 'approved' : application.waiver_status,
      seq,
    ]
  );
  const preferences = await loadPreferences(application.id);
  const payload: ApplicationConfirmedPayload = {
    applicationId: application.id,
    candidateId: application.candidate_id,
    examId: application.exam_id,
    applicationNo: application.application_no,
    confirmationSeq: seq,
    postId: application.post_id,
    districtPreferences: preferences,
    accessibility: application.accessibility,
    scribe: application.scribe,
    dob: application.dob,
  };
  await appendOutbox(client, 'application', {
    type: 'application.confirmed',
    aggregateType: 'application',
    aggregateId: application.id,
    payload,
  });
  return payload;
}

const router = Router();

router.post(
  '/api/v1/applications',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const candidateId = req.auth!.sub;
    const {
      examId,
      postId,
      departmentId,
      districtPreferences,
      accessibility = 'none',
      scribe = false,
      dob,
      name,
      phone,
    } = req.body ?? {};
    if (!examId || !postId || !Array.isArray(districtPreferences) || districtPreferences.length !== 3) {
      throw badRequest('examId, postId and exactly three districtPreferences are required');
    }
    if (!dob || !name) throw badRequest('dob and name are required');
    const existing = await myApplication(candidateId);
    if (existing) throw conflict('An application already exists for this candidate', { id: existing.id });

    const id = crypto.randomUUID();
    const noResult = await pool.query<{ no: string }>(
      `SELECT 'APP-' || upper(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g')) || '-' ||
              lpad(nextval('application_no_seq')::text, 7, '0') AS no`,
      [examId.slice(-6)]
    );
    const applicationNo = noResult.rows[0].no;
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO applications
           (id, candidate_id, exam_id, application_no, post_id, department_id, name, dob, phone,
            status, accessibility, scribe)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11)`,
        [
          id,
          candidateId,
          examId,
          applicationNo,
          postId,
          departmentId ?? null,
          name,
          dob,
          phone ?? null,
          accessibility,
          Boolean(scribe),
        ]
      );
      for (let i = 0; i < 3; i++) {
        await client.query(
          `INSERT INTO application_preferences (application_id, rank, district_id) VALUES ($1,$2,$3)`,
          [id, i + 1, districtPreferences[i]]
        );
      }
    });
    res.status(201).json({ id, applicationNo });
  })
);

router.get(
  '/api/v1/applications/me',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    res.json({ application, districtPreferences: await loadPreferences(application.id) });
  })
);

router.put(
  '/api/v1/applications/me/preferences',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    if (!['draft', 'submitted', 'fee_pending'].includes(application.status)) {
      throw conflict('Preferences can no longer be changed');
    }
    const prefs = req.body?.districtPreferences;
    if (!Array.isArray(prefs) || prefs.length !== 3) {
      throw badRequest('exactly three districtPreferences are required');
    }
    await withTransaction(pool, async (client) => {
      await client.query('DELETE FROM application_preferences WHERE application_id = $1', [
        application.id,
      ]);
      for (let i = 0; i < 3; i++) {
        await client.query(
          `INSERT INTO application_preferences (application_id, rank, district_id) VALUES ($1,$2,$3)`,
          [application.id, i + 1, prefs[i]]
        );
      }
    });
    res.json({ ok: true });
  })
);

router.post(
  '/api/v1/applications/me/submit',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    if (application.status !== 'draft') throw conflict('Application already submitted');
    const submittedAtUs = (await clock.nowMs()) * 1000;
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE applications SET status = 'fee_pending', submitted_at_us = $2, updated_at = now() WHERE id = $1`,
        [application.id, submittedAtUs]
      );
      await appendOutbox(client, 'application', {
        type: 'application.submitted',
        aggregateType: 'application',
        aggregateId: application.id,
        payload: {
          applicationId: application.id,
          candidateId: application.candidate_id,
          examId: application.exam_id,
          applicationNo: application.application_no,
          postId: application.post_id,
          submittedAtUs,
          districtPreferences: await loadPreferences(application.id),
          accessibility: application.accessibility,
          scribe: application.scribe,
        },
      });
    });
    res.json({ ok: true, submittedAtUs });
  })
);

router.post(
  '/api/v1/applications/me/waiver',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO waivers (id, application_id, status, reason) VALUES ($1,$2,'pending',$3)`,
        [crypto.randomUUID(), application.id, req.body?.reason ?? 'requested']
      );
      await client.query(`UPDATE applications SET waiver_status = 'pending' WHERE id = $1`, [
        application.id,
      ]);
    });
    res.json({ ok: true, status: 'pending' });
  })
);

router.post(
  '/api/v1/admin/applications/:id/waiver/approve',
  authRequired,
  roles('admin', 'finance'),
  asyncHandler(async (req, res) => {
    const application = await loadApplication(String(req.params.id));
    if (!application) throw notFound('Application not found');
    await withTransaction(pool, async (client) => {
      await client.query(`UPDATE waivers SET status = 'approved' WHERE application_id = $1`, [
        application.id,
      ]);
      const fresh = await loadApplication(application.id);
      if (fresh) await confirmApplication(client, fresh, 'waiver');
    });
    res.json({ ok: true });
  })
);

router.post(
  '/api/v1/applications/me/photo',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    const { photoBase64, contentType = 'image/png' } = req.body ?? {};
    if (!photoBase64) throw badRequest('photoBase64 is required');
    const buffer = Buffer.from(String(photoBase64), 'base64');
    const hash = createHash('sha256').update(buffer).digest('hex');
    const key = `photos/${application.candidate_id}/${hash}.png`;
    await store.put(key, buffer, contentType);
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE applications SET photo_key = $2, photo_hash = $3, updated_at = now() WHERE id = $1`,
        [application.id, key, hash]
      );
      await appendOutbox(client, 'application', {
        type: 'application.photo.changed',
        aggregateType: 'application',
        aggregateId: application.id,
        payload: {
          applicationId: application.id,
          candidateId: application.candidate_id,
          examId: application.exam_id,
          photoKey: key,
          photoHash: hash,
        },
      });
    });
    res.json({ ok: true, photoHash: hash });
  })
);

router.post(
  '/api/v1/applications/me/withdraw',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const application = await myApplication(req.auth!.sub);
    if (!application) throw notFound('No application found');
    await withTransaction(pool, async (client) => {
      await client.query(`UPDATE applications SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [
        application.id,
      ]);
      await appendOutbox(client, 'application', {
        type: 'application.withdrawn',
        aggregateType: 'application',
        aggregateId: application.id,
        payload: {
          applicationId: application.id,
          candidateId: application.candidate_id,
          examId: application.exam_id,
          reason: req.body?.reason ?? 'candidate request',
        },
      });
    });
    res.json({ ok: true });
  })
);

router.get(
  '/internal/eligible-applicants',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const limit = Math.min(Number(req.query.limit ?? 5000), 10_000);
    const cursor = Number(req.query.cursor ?? 0);
    let cutoff = Number(req.query.cutoff ?? 0);
    if (!cutoff) {
      const max = await pool.query<{ max: string | null }>(
        `SELECT MAX(confirmation_seq)::text AS max FROM applications WHERE exam_id = $1 AND status = 'confirmed'`,
        [examId]
      );
      cutoff = Number(max.rows[0]?.max ?? 0);
    }
    const result = await pool.query(
      `SELECT a.id AS "applicationId", a.candidate_id AS "candidateId", a.application_no AS "applicationNo",
              a.post_id AS "postId", a.department_id AS "departmentId", a.name, a.dob,
              a.accessibility, a.scribe, a.submitted_at_us AS "submittedAtUs",
              a.confirmation_seq AS "confirmationSeq",
              array_agg(p.district_id ORDER BY p.rank) AS preferences
         FROM applications a
         JOIN application_preferences p ON p.application_id = a.id
        WHERE a.exam_id = $1 AND a.status = 'confirmed'
          AND a.confirmation_seq <= $2 AND a.confirmation_seq > $3
        GROUP BY a.id
        ORDER BY a.confirmation_seq
        LIMIT $4`,
      [examId, cutoff, cursor, limit]
    );
    res.json({
      cutoff,
      candidates: result.rows,
      nextCursor:
        result.rows.length === limit ? result.rows[result.rows.length - 1].confirmationSeq : null,
    });
  })
);

router.get(
  '/internal/applications/by-candidate/:candidateId',
  asyncHandler(async (req, res) => {
    const result = await pool.query<ApplicationRow>(
      `SELECT * FROM applications WHERE candidate_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [String(req.params.candidateId)]
    );
    if (!result.rows[0]) throw notFound('Application not found');
    res.json({ application: result.rows[0], districtPreferences: await loadPreferences(result.rows[0].id) });
  })
);

router.get(
  '/internal/applications/:id',
  asyncHandler(async (req, res) => {
    const application = await loadApplication(String(req.params.id));
    if (!application) throw notFound('Application not found');
    res.json({ application, districtPreferences: await loadPreferences(application.id) });
  })
);

router.get(
  '/internal/applications',
  asyncHandler(async (req, res) => {
    const ids = String(req.query.ids ?? '')
      .split(',')
      .filter(Boolean);
    if (ids.length === 0) return res.json({ applications: [] });
    const result = await pool.query(
      `SELECT id, candidate_id, exam_id, application_no, post_id, department_id, name, dob,
              accessibility, scribe, submitted_at_us, confirmation_seq, photo_key, photo_hash
         FROM applications WHERE id = ANY($1::uuid[])`,
      [ids]
    );
    res.json({ applications: result.rows });
  })
);

router.get(
  '/internal/candidates/meta',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const limit = Math.min(Number(req.query.limit ?? 5000), 10_000);
    const cursor = String(req.query.cursor ?? '00000000-0000-0000-0000-000000000000');
    const result = await pool.query(
      `SELECT candidate_id AS "candidateId", application_no AS "applicationNo", name, dob,
              post_id AS "postId", department_id AS "departmentId"
         FROM applications
        WHERE exam_id = $1 AND status = 'confirmed' AND candidate_id > $2
        ORDER BY candidate_id
        LIMIT $3`,
      [examId, cursor, limit]
    );
    res.json({
      candidates: result.rows,
      nextCursor: result.rows.length === limit ? result.rows[result.rows.length - 1].candidateId : null,
    });
  })
);

router.get(
  '/api/v1/admin/applications',
  authRequired,
  roles('admin', 'finance'),
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const result = await pool.query(
      `SELECT id, application_no, candidate_id, name, status, fee_status, waiver_status,
              accessibility, confirmation_seq, created_at
         FROM applications WHERE ($1 = '' OR exam_id = $1)
        ORDER BY created_at DESC LIMIT 200`,
      [examId]
    );
    res.json({ applications: result.rows });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const duplicates = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT candidate_id, exam_id FROM applications GROUP BY candidate_id, exam_id HAVING count(*) > 1
       ) x`
    );
    const badConfirmed = await pool.query(
      `SELECT count(*)::int AS count FROM applications
        WHERE status = 'confirmed' AND (confirmation_seq IS NULL OR fee_status NOT IN ('paid','waived'))`
    );
    res.json({
      ok: duplicates.rows[0].count === 0 && badConfirmed.rows[0].count === 0,
      checks: [
        { name: 'one_application_per_candidate', ok: duplicates.rows[0].count === 0, violations: duplicates.rows[0].count },
        { name: 'confirmed_has_fee_settlement', ok: badConfirmed.rows[0].count === 0, violations: badConfirmed.rows[0].count },
      ],
    });
  })
);

const app = createApp({ name: 'application', pool, routes: router });
const server = startHttp(app, servicePort('application'), 'application');
const relay = startOutboxRelay({ pool, producer: 'application', redisUrl: config.redisUrl });

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:application',
  consumer: 'application-1',
  handlers: {
    'payment.succeeded': async (event: EventEnvelope, client) => {
      const payload = event.payload as { purpose: string; applicationId: string };
      if (payload.purpose !== 'exam_fee') return;
      const application = await loadApplication(payload.applicationId);
      if (!application) return;
      await confirmApplication(client, application, 'payment');
    },
  },
});
await consumer.start();

async function shutdown(): Promise<void> {
  logger.info('application shutting down');
  await consumer.stop();
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
