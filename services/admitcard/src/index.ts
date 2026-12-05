import 'dotenv/config';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Router } from 'express';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {
  EventConsumer,
  ObjectStore,
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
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
  startOutboxRelay,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import { QUEUES, type EventEnvelope } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('admitcard'), 15);
await waitForDb(pool);
const store = new ObjectStore();

interface CardRow {
  id: string;
  candidate_id: string;
  exam_id: string;
  application_id: string;
  centre_id: string;
  shift_id: number;
  version: number;
  status: string;
  object_key: string;
  sha256: string;
  photo_hash: string | null;
  qr_token: string;
  generation_run_id: string | null;
  issued_at: string;
  superseded_at: string | null;
}

interface ApplicationContext {
  application: {
    id: string;
    candidate_id: string;
    exam_id: string;
    application_no: string;
    name: string;
    dob: string;
    post_id: string;
    photo_key: string | null;
    photo_hash: string | null;
  };
  allocation: { centreId: string; shiftId: number; applicationId: string };
  centre: { id: string; code: string; name: string; districtName: string };
  exam: { id: string; name: string; examDate: string };
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { 'x-internal-token': config.internalToken } });
  if (!response.ok) throw new Error(`internal request failed ${response.status}: ${url}`);
  return (await response.json()) as T;
}

const centreCache = new Map<string, ApplicationContext['centre']>();
const examCache = new Map<string, ApplicationContext['exam']>();

async function getContexts(candidateIds: string[]): Promise<ApplicationContext[]> {
  if (candidateIds.length === 0) return [];
  const allocations = await fetchJson<{
    allocations: Array<{
      candidateId: string;
      applicationId: string;
      centreId: string;
      shiftId: number;
    }>;
  }>(`${serviceUrl('allocation')}/internal/allocations?ids=${candidateIds.join(',')}`);
  const applicationIds = allocations.allocations.map((a) => a.applicationId);
  if (applicationIds.length === 0) return [];
  const applications = await fetchJson<{
    applications: Array<ApplicationContext['application']>;
  }>(`${serviceUrl('application')}/internal/applications?ids=${applicationIds.join(',')}`);
  const byApplication = new Map(applications.applications.map((a) => [a.id, a]));
  const contexts: ApplicationContext[] = [];
  for (const allocation of allocations.allocations) {
    const application = byApplication.get(allocation.applicationId);
    if (!application) continue;
    let centre = centreCache.get(allocation.centreId);
    if (!centre) {
      const response = await fetchJson<{ centre: ApplicationContext['centre'] }>(
        `${serviceUrl('allocation')}/internal/centres/${allocation.centreId}`
      );
      centre = response.centre;
      centreCache.set(allocation.centreId, centre);
    }
    let exam = examCache.get(application.exam_id);
    if (!exam) {
      const response = await fetchJson<{ exam: ApplicationContext['exam'] }>(
        `${serviceUrl('allocation')}/internal/exams/${application.exam_id}`
      );
      exam = response.exam;
      examCache.set(application.exam_id, exam);
    }
    contexts.push({ application, allocation, centre, exam });
  }
  return contexts;
}

function signQr(cardId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, c: cardId, k: config.qrKeyId })
  ).toString('base64url');
  const signature = createHmac('sha256', config.qrSigningKey)
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}

async function renderCard(context: ApplicationContext, card: CardRow): Promise<Buffer> {
  const { application, centre, exam } = context;
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: 'Admit Card' } });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  const finished = new Promise<Buffer>((resolve) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });

  doc.rect(0, 0, 595, 8).fill('#0f5132');
  doc.fillColor('#111827').fontSize(18).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(12).fillColor('#374151').text(exam.name, { align: 'center' });
  doc.moveDown(0.4);
  doc.fontSize(16).fillColor('#0f5132').text('ADMIT CARD', { align: 'center' });
  doc.moveDown(1);

  const left = 40;
  let y = 160;
  doc.fontSize(11).fillColor('#111827');
  doc.text(`Name: ${application.name}`, left, y);
  y += 22;
  doc.text(`Application No: ${application.application_no}`, left, y);
  y += 22;
  doc.text(`Date of Birth: ${String(application.dob).slice(0, 10)}`, left, y);
  y += 22;
  doc.text(`Post: ${application.post_id}`, left, y);
  y += 22;
  doc.text(`Centre: ${centre.code} - ${centre.name}`, left, y);
  y += 22;
  doc.text(`District: ${centre.districtName}`, left, y);
  y += 22;
  doc.text(`Shift: ${context.allocation.shiftId} of 3`, left, y);
  y += 22;
  doc.text(`Exam Date: ${String(exam.examDate).slice(0, 10)}`, left, y);
  y += 34;
  doc.fontSize(9).fillColor('#6b7280').text(
    'Carry this card and a photo ID. Reach the centre 45 minutes before the shift. ' +
      'The QR code is the live validity check; a replaced card is invalid even if printed.',
    left,
    y,
    { width: 330 }
  );

  doc.rect(430, 150, 110, 135).stroke('#9ca3af');
  if (application.photo_key) {
    try {
      const photo = await store.getBuffer(application.photo_key);
      doc.image(photo, 434, 154, { fit: [102, 127] });
    } catch {
      doc.fillColor('#6b7280').fontSize(9).text('PHOTO', 430, 210, { width: 110, align: 'center' });
    }
  } else {
    const initials = application.name
      .split(/\s+/)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
    doc.fillColor('#6b7280').fontSize(24).text(initials, 430, 200, { width: 110, align: 'center' });
    doc.fontSize(8).text('PHOTO', 430, 250, { width: 110, align: 'center' });
  }

  const verifyUrl = `${config.publicBaseUrl.replace(/\/$/, '')}/verify?token=${encodeURIComponent(
    card.qr_token
  )}`;
  const qr = await QRCode.toBuffer(verifyUrl, { type: 'png', width: 220, margin: 1 });
  doc.image(qr, 405, 540, { width: 150 });
  doc.fontSize(8).fillColor('#6b7280').text('Scan to verify', 405, 695, { width: 150, align: 'center' });
  doc.fontSize(8).fillColor('#9ca3af').text(`Card ${card.id} v${card.version}`, 40, 790, {
    width: 515,
    align: 'center',
  });

  doc.end();
  return finished;
}

async function reserveCard(
  context: ApplicationContext,
  runId: string | null
): Promise<{ card: CardRow; existing: boolean }> {
  const { application, allocation } = context;
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `card:${application.candidate_id}:${application.exam_id}`,
    ]);
    const ready = await client.query<CardRow>(
      `SELECT * FROM admit_cards
        WHERE candidate_id = $1 AND exam_id = $2 AND status = 'ready'
          AND photo_hash IS NOT DISTINCT FROM $3
        LIMIT 1`,
      [application.candidate_id, application.exam_id, application.photo_hash]
    );
    if (ready.rows[0]) return { card: ready.rows[0], existing: true };

    const generating = await client.query<CardRow>(
      `SELECT * FROM admit_cards
        WHERE candidate_id = $1 AND exam_id = $2 AND status = 'generating'
          AND photo_hash IS NOT DISTINCT FROM $3
        ORDER BY version DESC LIMIT 1`,
      [application.candidate_id, application.exam_id, application.photo_hash]
    );
    if (generating.rows[0]) return { card: generating.rows[0], existing: false };

    const max = await client.query<{ version: number }>(
      `SELECT COALESCE(MAX(version), 0)::int AS version FROM admit_cards
        WHERE candidate_id = $1 AND exam_id = $2`,
      [application.candidate_id, application.exam_id]
    );
    const version = max.rows[0].version + 1;
    const cardId = randomUUID();
    const objectKey = `cards/${application.exam_id}/${application.candidate_id}/${version}.pdf`;
    const inserted = await client.query<CardRow>(
      `INSERT INTO admit_cards
         (id, candidate_id, exam_id, application_id, centre_id, shift_id, version, status,
          object_key, sha256, photo_hash, qr_token, generation_run_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'generating',$8,'',$9,$10,$11)
       RETURNING *`,
      [
        cardId,
        application.candidate_id,
        application.exam_id,
        allocation.applicationId,
        allocation.centreId,
        allocation.shiftId,
        version,
        objectKey,
        application.photo_hash,
        signQr(cardId),
        runId,
      ]
    );
    return { card: inserted.rows[0], existing: false };
  });
}

async function ensureCard(
  context: ApplicationContext,
  runId: string | null,
  refresh = true
): Promise<{ card: CardRow; oldCardId?: string; generated: boolean }> {
  const reservation = await reserveCard(context, runId);
  if (reservation.existing) return { card: reservation.card, generated: false };
  if (reservation.card.status === 'ready') return { card: reservation.card, generated: false };

  let pdf: Buffer;
  try {
    pdf = await renderCard(context, reservation.card);
  } catch (error) {
    await pool.query(`UPDATE admit_cards SET status = 'failed' WHERE id = $1`, [reservation.card.id]);
    throw error;
  }
  const sha256 = createHash('sha256').update(pdf).digest('hex');
  await store.put(reservation.card.object_key, pdf, 'application/pdf');

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `card:${context.application.candidate_id}:${context.application.exam_id}`,
    ]);
    const old = await client.query<{ id: string }>(
      `SELECT id FROM admit_cards
        WHERE candidate_id = $1 AND exam_id = $2 AND status = 'ready' AND id <> $3
        FOR UPDATE`,
      [context.application.candidate_id, context.application.exam_id, reservation.card.id]
    );
    await client.query(
      `UPDATE admit_cards SET status = 'superseded', superseded_at = now()
        WHERE candidate_id = $1 AND exam_id = $2 AND status = 'ready' AND id <> $3`,
      [context.application.candidate_id, context.application.exam_id, reservation.card.id]
    );
    await client.query(
      `UPDATE admit_cards SET status = 'ready', sha256 = $2, issued_at = now() WHERE id = $1`,
      [reservation.card.id, sha256]
    );
    if (runId) {
      await client.query(
        `UPDATE card_run_items SET status = 'ready', card_id = $3, attempts = attempts + 1, last_error = NULL
          WHERE run_id = $1 AND candidate_id = $2`,
        [runId, context.application.candidate_id, reservation.card.id]
      );
      if (refresh) await refreshRun(client, runId);
    }
    return {
      card: { ...reservation.card, status: 'ready', sha256 },
      oldCardId: old.rows[0]?.id,
      generated: true,
    };
  });
}

async function refreshRun(client: import('pg').PoolClient, runId: string): Promise<void> {
  await client.query(
    `UPDATE card_runs r
        SET completed = x.completed, failed = x.failed,
            status = CASE WHEN x.pending = 0 AND x.generating = 0 THEN 'completed' ELSE 'running' END,
            finished_at = CASE WHEN x.pending = 0 AND x.generating = 0 THEN now() ELSE r.finished_at END
       FROM (
         SELECT count(*) FILTER (WHERE status IN ('ready','skipped'))::int AS completed,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'generating')::int AS generating
           FROM card_run_items WHERE run_id = $1
       ) x
      WHERE r.id = $1`,
    [runId]
  );
}

async function processBatch(runId: string, examId: string, candidateIds: string[]): Promise<void> {
  const contexts = await getContexts(candidateIds);
  if (contexts.length === 0) return;
  await pool.query(
    `UPDATE card_run_items SET status = 'generating', attempts = attempts + 1
      WHERE run_id = $1 AND candidate_id = ANY($2::uuid[])`,
    [runId, contexts.map((c) => c.application.candidate_id)]
  );
  const generated: CardRow[] = [];
  const chunkSize = 5;
  for (let i = 0; i < contexts.length; i += chunkSize) {
    const slice = contexts.slice(i, i + chunkSize);
    await Promise.all(
      slice.map(async (context) => {
        try {
          const result = await ensureCard(context, runId, false);
          if (result.generated) {
            generated.push(result.card);
          } else {
            await pool.query(
              `UPDATE card_run_items SET status = 'skipped', card_id = $3
                WHERE run_id = $1 AND candidate_id = $2`,
              [runId, context.application.candidate_id, result.card.id]
            );
          }
        } catch (error) {
          logger.error({ err: error, candidateId: context.application.candidate_id }, 'card failed');
          await pool.query(
            `UPDATE card_run_items SET status = 'failed', last_error = $3
              WHERE run_id = $1 AND candidate_id = $2`,
            [runId, context.application.candidate_id, String(error)]
          );
        }
      })
    );
    await withTransaction(pool, (client) => refreshRun(client, runId));
  }
  if (generated.length > 0) {
    await withTransaction(pool, async (client) => {
      await appendOutbox(client, 'admitcard', {
        type: 'admit_card.batch.generated',
        aggregateType: 'card_run',
        aggregateId: runId,
        payload: {
          runId,
          examId,
          count: generated.length,
          cards: generated.map((card) => ({
            cardId: card.id,
            candidateId: card.candidate_id,
            version: card.version,
            objectKey: card.object_key,
            centreId: card.centre_id,
            shiftId: card.shift_id,
            photoHash: card.photo_hash,
          })),
        },
      });
    });
  }
  logger.info({ runId, generated: generated.length, total: contexts.length }, 'card batch processed');
}

async function processUrgent(candidateId: string, reason: string): Promise<void> {
  const contexts = await getContexts([candidateId]);
  const context = contexts[0];
  if (!context) return;
  const result = await ensureCard(context, null);
  if (!result.generated) return;
  await withTransaction(pool, async (client) => {
    await appendOutbox(client, 'admitcard', {
      type: 'admit_card.reissued',
      aggregateType: 'admit_card',
      aggregateId: result.card.id,
      payload: {
        cardId: result.card.id,
        oldCardId: result.oldCardId,
        candidateId: result.card.candidate_id,
        examId: result.card.exam_id,
        version: result.card.version,
        objectKey: result.card.object_key,
        reason,
      },
    });
  });
}

async function invalidateCards(
  client: import('pg').PoolClient,
  candidateId: string,
  reason: string
): Promise<void> {
  const cards = await client.query<CardRow>(
    `UPDATE admit_cards SET status = 'superseded', superseded_at = now()
      WHERE candidate_id = $1 AND status = 'ready'
      RETURNING *`,
    [candidateId]
  );
  for (const card of cards.rows) {
    await appendOutbox(client, 'admitcard', {
      type: 'admit_card.invalidated',
      aggregateType: 'admit_card',
      aggregateId: card.id,
      payload: {
        cardId: card.id,
        candidateId: card.candidate_id,
        examId: card.exam_id,
        reason,
      },
    });
  }
}

const router = Router();

router.post(
  '/api/v1/admin/card-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { examId, kind = 'bulk' } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO card_runs (id, exam_id, kind, status) VALUES ($1,$2,$3,'running')`,
      [runId, examId, kind]
    );
    let cursor = '00000000-0000-0000-0000-000000000000';
    let total = 0;
    for (;;) {
      const page = await fetchJson<{
        allocations: Array<{ candidateId: string }>;
        nextCursor: string | null;
      }>(
        `${serviceUrl('allocation')}/internal/allocations?examId=${encodeURIComponent(
          examId
        )}&cursor=${cursor}&limit=1000`
      );
      if (page.allocations.length === 0) break;
      const ids = page.allocations.map((a) => a.candidateId);
      await pool.query(
        `INSERT INTO card_run_items (run_id, candidate_id)
         SELECT $1, unnest($2::uuid[])
         ON CONFLICT DO NOTHING`,
        [runId, ids]
      );
      total += ids.length;
      for (let i = 0; i < ids.length; i += 20) {
        const batch = ids.slice(i, i + 20);
        await enqueue(
          kind === 'priority' ? QUEUES.cardPriority : QUEUES.cardBulk,
          'generate',
          { runId, examId, candidateIds: batch, kind },
          { jobId: `card-${runId}-${batch[0]}` }
        );
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    await pool.query(`UPDATE card_runs SET total = $2 WHERE id = $1`, [runId, total]);
    res.status(202).json({ runId, total });
  })
);

router.get(
  '/api/v1/admin/card-runs/:id',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query('SELECT * FROM card_runs WHERE id = $1', [
      String(req.params.id),
    ]);
    if (!result.rows[0]) throw notFound('Card run not found');
    res.json({ run: result.rows[0] });
  })
);

router.get(
  '/api/v1/admin/card-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT * FROM card_runs ORDER BY created_at DESC LIMIT 50`
    );
    res.json({ runs: result.rows });
  })
);

router.post(
  '/api/v1/admin/card-runs/:id/retry',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const runId = String(req.params.id);
    const run = await pool.query<{ exam_id: string; kind: string }>(
      'SELECT exam_id, kind FROM card_runs WHERE id = $1',
      [runId]
    );
    if (!run.rows[0]) throw notFound('Card run not found');
    const pending = await pool.query<{ candidate_id: string }>(
      `SELECT candidate_id FROM card_run_items
        WHERE run_id = $1 AND status IN ('pending','failed')
        ORDER BY candidate_id LIMIT 5000`,
      [runId]
    );
    const ids = pending.rows.map((r) => r.candidate_id);
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20);
      await enqueue(
        run.rows[0].kind === 'priority' ? QUEUES.cardPriority : QUEUES.cardBulk,
        'generate',
        { runId, examId: run.rows[0].exam_id, candidateIds: batch, kind: run.rows[0].kind },
        { jobId: `retry-${runId}-${batch[0]}` }
      );
    }
    res.json({ queued: ids.length });
  })
);

router.get(
  '/api/v1/me/admit-card',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const card = await pool.query<CardRow>(
      `SELECT * FROM admit_cards WHERE candidate_id = $1 AND status = 'ready'
        ORDER BY version DESC LIMIT 1`,
      [req.auth!.sub]
    );
    if (card.rows[0]) {
      const row = card.rows[0];
      res.json({
        status: 'ready',
        card: {
          id: row.id,
          version: row.version,
          centreId: row.centre_id,
          shiftId: row.shift_id,
          issuedAt: row.issued_at,
        },
        downloadUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/api/v1/me/admit-card/file`,
      });
      return;
    }
    const latest = await pool.query(
      `SELECT i.status, r.id AS run_id, r.total, r.completed, r.failed
         FROM card_run_items i JOIN card_runs r ON r.id = i.run_id
        WHERE i.candidate_id = $1 ORDER BY r.created_at DESC LIMIT 1`,
      [req.auth!.sub]
    );
    res.json({
      status: latest.rows[0]?.status ?? 'not_requested',
      progress: latest.rows[0]
        ? {
            runId: latest.rows[0].run_id,
            total: latest.rows[0].total,
            completed: latest.rows[0].completed,
            failed: latest.rows[0].failed,
          }
        : null,
    });
  })
);

router.get(
  '/api/v1/me/admit-card/file',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const card = await pool.query<CardRow>(
      `SELECT * FROM admit_cards WHERE candidate_id = $1 AND status = 'ready'
        ORDER BY version DESC LIMIT 1`,
      [req.auth!.sub]
    );
    if (!card.rows[0]) {
      const superseded = await pool.query(
        `SELECT 1 FROM admit_cards WHERE candidate_id = $1 AND status = 'superseded' LIMIT 1`,
        [req.auth!.sub]
      );
      res.status(superseded.rows[0] ? 410 : 202).json({
        error: {
          code: superseded.rows[0] ? 'CARD_INVALID' : 'CARD_NOT_READY',
          message: superseded.rows[0] ? 'This card has been replaced or withdrawn' : 'Card is still generating',
        },
      });
      return;
    }
    const url = await store.presignGet(card.rows[0].object_key, 120);
    res.redirect(302, url);
  })
);

router.post(
  '/api/v1/admin/workers/crash',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    res.status(202).json({ ok: true, worker: 'admitcard' });
    setTimeout(() => process.exit(1), 150);
  })
);

router.get(
  '/internal/cards/:candidateId',
  asyncHandler(async (req, res) => {
    const card = await pool.query<CardRow>(
      `SELECT * FROM admit_cards WHERE candidate_id = $1 AND status = 'ready'
        ORDER BY version DESC LIMIT 1`,
      [String(req.params.candidateId)]
    );
    res.json({ card: card.rows[0] ?? null });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const multiple = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT candidate_id, exam_id FROM admit_cards WHERE status = 'ready'
          GROUP BY candidate_id, exam_id HAVING count(*) > 1
       ) x`
    );
    const readyWithoutObject = await pool.query(
      `SELECT count(*)::int AS count FROM admit_cards WHERE status = 'ready' AND (sha256 = '' OR object_key = '')`
    );
    res.json({
      ok: multiple.rows[0].count === 0 && readyWithoutObject.rows[0].count === 0,
      checks: [
        { name: 'I8_one_ready_card', ok: multiple.rows[0].count === 0, violations: multiple.rows[0].count },
        { name: 'cards_have_objects', ok: readyWithoutObject.rows[0].count === 0, violations: readyWithoutObject.rows[0].count },
      ],
    });
  })
);

const app = createApp({ name: 'admitcard', pool, routes: router });
const server = startHttp(app, servicePort('admitcard'), 'admitcard');
const relay = startOutboxRelay({ pool, producer: 'admitcard', redisUrl: config.redisUrl });

const bulkWorker = createWorker(
  QUEUES.cardBulk,
  async (job) => {
    const data = job.data as { runId: string; examId: string; candidateIds: string[] };
    await processBatch(data.runId, data.examId, data.candidateIds);
  },
  { concurrency: 4 }
);
const priorityWorker = createWorker(
  QUEUES.cardPriority,
  async (job) => {
    const data = job.data as { runId: string; examId: string; candidateIds: string[] };
    await processBatch(data.runId, data.examId, data.candidateIds);
  },
  { concurrency: 4 }
);
const urgentWorker = createWorker(
  QUEUES.cardUrgent,
  async (job) => {
    const data = job.data as { candidateId: string; reason: string };
    await processUrgent(data.candidateId, data.reason);
  },
  { concurrency: 4 }
);

await Promise.all([bulkWorker.waitUntilReady(), priorityWorker.waitUntilReady(), urgentWorker.waitUntilReady()]);
logger.info({ workers: ['bulk','priority','urgent'] }, 'card workers ready');

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:admitcard',
  consumer: 'admitcard-1',
  handlers: {
    'application.photo.changed': async (event: EventEnvelope) => {
      const payload = event.payload as { candidateId: string };
      await enqueue(
        QUEUES.cardUrgent,
        'reissue',
        { candidateId: payload.candidateId, reason: 'photo changed' },
        { jobId: `urgent-photo-${payload.candidateId}` }
      );
    },
    'application.withdrawn': async (event: EventEnvelope, client) => {
      const payload = event.payload as { candidateId: string };
      await invalidateCards(client, payload.candidateId, 'application withdrawn');
    },
    'centre.reallocated': async (event: EventEnvelope, client) => {
      const payload = event.payload as {
        examId: string;
        centreId: string;
        candidates: Array<{ candidateId: string }>;
      };
      for (const candidate of payload.candidates) {
        await invalidateCards(client, candidate.candidateId, 'centre cancelled; reissued');
      }
      await enqueue(
        QUEUES.cardPriority,
        'reissue-batch',
        {
          runId: randomUUID(),
          examId: payload.examId,
          candidateIds: payload.candidates.map((c) => c.candidateId),
          kind: 'priority',
        },
        { jobId: `priority-${payload.centreId}-${Date.now()}` }
      );
    },
  },
});
await consumer.start();

const sweeper = setInterval(async () => {
  try {
    await pool.query(
      `UPDATE card_run_items SET status = 'pending'
        WHERE status = 'generating' AND attempts > 0
          AND run_id IN (SELECT id FROM card_runs WHERE created_at < now() - interval '1 minute')`
    );
    await pool.query(
      `UPDATE card_runs r SET status = 'completed', finished_at = now()
        WHERE r.status = 'running'
          AND NOT EXISTS (SELECT 1 FROM card_run_items i WHERE i.run_id = r.id AND i.status IN ('pending','generating'))`
    );
  } catch (error) {
    logger.warn({ err: error }, 'card sweeper failed');
  }
}, 10_000);
sweeper.unref();

async function shutdown(): Promise<void> {
  logger.info('admitcard shutting down');
  clearInterval(sweeper);
  await Promise.all([bulkWorker.close(), priorityWorker.close(), urgentWorker.close()]);
  await consumer.stop();
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
