import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  ObjectStore,
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
  config,
  forbidden,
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
import type { EventEnvelope } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('scanning'));
await waitForDb(pool);
const store = new ObjectStore();

interface SheetManifest {
  sheetSerial: string;
  candidateId: string;
  sha256: string;
  readable?: boolean;
  answers?: Record<string, string>;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function manifestHash(sheets: SheetManifest[]): string {
  const canonical = [...sheets]
    .sort((a, b) => (a.sheetSerial < b.sheetSerial ? -1 : 1))
    .map((s) => `${s.sheetSerial}|${s.candidateId}|${s.sha256}|${s.readable ?? true}`)
    .join('\n');
  return sha256(canonical);
}

function isPng(buffer: Buffer): boolean {
  return (
    buffer.length > 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  );
}

function hubOrAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-internal-token') === config.internalToken) return next();
  authRequired(req, res, (error?: unknown) => {
    if (error) return next(error);
    if (!req.auth || !['scanning', 'admin'].includes(req.auth.role)) return next(forbidden());
    next();
  });
}

const router = Router();

router.post(
  '/api/v1/hubs/batches',
  hubOrAdmin,
  asyncHandler(async (req, res) => {
    const { hubId, examId, centreId, shiftId, batchNo, sheets } = req.body ?? {};
    if (!hubId || !examId || !centreId || !shiftId || !batchNo || !Array.isArray(sheets)) {
      throw badRequest('hubId, examId, centreId, shiftId, batchNo and sheets are required');
    }
    const hash = manifestHash(sheets);
    const existing = await pool.query<{ id: string }>(
      `SELECT id FROM scan_batches WHERE hub_id = $1 AND (batch_no = $2 OR manifest_sha256 = $3) LIMIT 1`,
      [hubId, batchNo, hash]
    );
    if (existing.rows[0]) {
      res.status(200).json({ batchId: existing.rows[0].id, existing: true });
      return;
    }
    const batchId = randomUUID();
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO scan_batches
           (id, hub_id, exam_id, centre_id, shift_id, batch_no, manifest_sha256, expected_sheets, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open')`,
        [batchId, hubId, examId, centreId, shiftId, batchNo, hash, sheets.length]
      );
      for (const sheet of sheets) {
        await client.query(
          `INSERT INTO sheets
             (id, batch_id, sheet_serial, candidate_id, shift_id, status, readable, answers)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (batch_id, sheet_serial) DO NOTHING`,
          [
            randomUUID(),
            batchId,
            sheet.sheetSerial,
            sheet.candidateId,
            shiftId,
            sheet.readable === false ? 'needs_review' : 'uploaded',
            sheet.readable !== false,
            sheet.answers ? JSON.stringify(sheet.answers) : null,
          ]
        );
      }
    });
    res.status(201).json({ batchId, expected: sheets.length });
  })
);

async function uploadChunk(req: Request, res: Response): Promise<void> {
  if (req.header('x-internal-token') !== config.internalToken) {
    throw forbidden('Internal token required');
  }
    const batchId = String(req.params.id);
    const serial = String(req.params.serial);
    const body = req.body as Buffer;
    const batch = await pool.query(
      `SELECT id, status FROM scan_batches WHERE id = $1`,
      [batchId]
    );
    if (!batch.rows[0]) throw notFound('Batch not found');
    if (batch.rows[0].status === 'completed') throw badRequest('Batch already completed');
    const sheet = await pool.query(
      `SELECT id, readable FROM sheets WHERE batch_id = $1 AND sheet_serial = $2`,
      [batchId, serial]
    );
    if (!sheet.rows[0]) throw notFound('Sheet not in manifest');

    const declared = req.header('x-content-sha256');
    const actual = sha256(body);
    const valid = Boolean(declared && declared === actual && isPng(body));
    const imageKey = `sheets/${batchId}/${serial}.png`;
    if (valid) await store.put(imageKey, body, 'image/png');

    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE sheets
            SET image_key = $3, image_sha256 = $4, status = $5, readable = $6, updated_at = now()
          WHERE batch_id = $1 AND sheet_serial = $2`,
        [
          batchId,
          serial,
          valid ? imageKey : null,
          actual,
          valid
            ? sheet.rows[0].readable
              ? 'validated'
              : 'needs_review'
            : 'corrupt',
          valid && sheet.rows[0].readable,
        ]
      );
      await client.query(
        `UPDATE scan_batches SET received_sheets = (
           SELECT count(*) FROM sheets WHERE batch_id = $1 AND (image_key IS NOT NULL OR status IN ('corrupt','needs_review'))
         ) WHERE id = $1`,
        [batchId]
      );
      if (!valid) {
        await client.query(
          `INSERT INTO review_queue (sheet_id, reason, status)
           VALUES ($1, 'corrupt image', 'open')
           ON CONFLICT (sheet_id) DO NOTHING`,
          [sheet.rows[0].id]
        );
      }
    });
  res.status(valid ? 200 : 422).json({ ok: valid, sheetStatus: valid ? 'validated' : 'corrupt' });
}

router.post(
  '/api/v1/hubs/batches/:id/complete',
  hubOrAdmin,
  asyncHandler(async (req, res) => {
    const batchId = String(req.params.id);
    const batch = await pool.query(
      `SELECT * FROM scan_batches WHERE id = $1`,
      [batchId]
    );
    if (!batch.rows[0]) throw notFound('Batch not found');
    if (batch.rows[0].status === 'completed') {
      res.json({ ok: true, alreadyCompleted: true });
      return;
    }
    const sheets = await pool.query<{
      id: string;
      sheet_serial: string;
      candidate_id: string;
      status: string;
      image_key: string | null;
    }>(`SELECT id, sheet_serial, candidate_id, status, image_key FROM sheets WHERE batch_id = $1`, [batchId]);
    const notUploaded = sheets.rows.filter((s) => s.status === 'uploaded');
    if (notUploaded.length > 0) {
      res.status(409).json({
        error: { code: 'MISSING_CHUNKS', message: 'Some sheets are not uploaded' },
        missing: notUploaded.map((s) => s.sheet_serial),
      });
      return;
    }
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE scan_batches SET status = 'completed', completed_at = now() WHERE id = $1`,
        [batchId]
      );
      await appendOutbox(client, 'scanning', {
        type: 'scan.batch.completed',
        aggregateType: 'scan_batch',
        aggregateId: batchId,
        payload: {
          batchId,
          hubId: batch.rows[0].hub_id,
          examId: batch.rows[0].exam_id,
          centreId: batch.rows[0].centre_id,
          shiftId: batch.rows[0].shift_id,
          sheetIds: sheets.rows.map((s) => s.id),
          count: sheets.rows.length,
          needsReview: sheets.rows.filter((s) => s.status === 'needs_review').length,
          corrupt: sheets.rows.filter((s) => s.status === 'corrupt').length,
        },
      });
      for (const sheet of sheets.rows.filter(
        (s) => s.status === 'needs_review' || s.status === 'corrupt'
      )) {
        await appendOutbox(client, 'scanning', {
          type: 'sheet.review.required',
          aggregateType: 'sheet',
          aggregateId: sheet.id,
          payload: {
            sheetId: sheet.id,
            batchId,
            candidateId: sheet.candidate_id,
            reason: sheet.status === 'corrupt' ? 'corrupt image' : 'unreadable by machine',
          },
        });
      }
    });
    res.json({ ok: true, sheets: sheets.rows.length });
  })
);

router.get(
  '/api/v1/hubs/batches/:id',
  hubOrAdmin,
  asyncHandler(async (req, res) => {
    const batch = await pool.query(`SELECT * FROM scan_batches WHERE id = $1`, [
      String(req.params.id),
    ]);
    if (!batch.rows[0]) throw notFound('Batch not found');
    const sheets = await pool.query(
      `SELECT sheet_serial, status FROM sheets WHERE batch_id = $1 ORDER BY sheet_serial`,
      [String(req.params.id)]
    );
    res.json({
      batch: batch.rows[0],
      missing: sheets.rows
        .filter((s) => s.status === 'uploaded')
        .map((s) => s.sheet_serial),
      sheets: sheets.rows,
    });
  })
);

router.post(
  '/api/v1/admin/attendance',
  authRequired,
  roles('admin', 'scanning'),
  asyncHandler(async (req, res) => {
    const { centreId, shiftId, records } = req.body ?? {};
    if (!centreId || !shiftId || !Array.isArray(records)) {
      throw badRequest('centreId, shiftId and records are required');
    }
    const accepted: typeof records = [];
    await withTransaction(pool, async (client) => {
      for (const record of records) {
        const inserted = await client.query(
          `INSERT INTO attendance_facts
             (id, centre_id, shift_id, candidate_id, status, effective_at, source_seq)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (centre_id, shift_id, candidate_id, source_seq) DO NOTHING`,
          [
            randomUUID(),
            centreId,
            shiftId,
            record.candidateId,
            record.status,
            record.effectiveAt,
            record.sourceSeq,
          ]
        );
        if (!inserted.rowCount) continue;
        accepted.push(record);
        await client.query(
          `INSERT INTO attendance_current
             (centre_id, shift_id, candidate_id, status, effective_at, source_seq, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,now())
           ON CONFLICT (centre_id, shift_id, candidate_id) DO UPDATE
             SET status = EXCLUDED.status, effective_at = EXCLUDED.effective_at,
                 source_seq = EXCLUDED.source_seq, updated_at = now()
           WHERE EXCLUDED.effective_at > attendance_current.effective_at
              OR (EXCLUDED.effective_at = attendance_current.effective_at
                  AND EXCLUDED.source_seq > attendance_current.source_seq)`,
          [
            centreId,
            shiftId,
            record.candidateId,
            record.status,
            record.effectiveAt,
            record.sourceSeq,
          ]
        );
      }
      if (accepted.length > 0) {
        await appendOutbox(client, 'scanning', {
          type: 'attendance.recorded',
          aggregateType: 'attendance',
          aggregateId: `${centreId}:${shiftId}`,
          payload: { centreId, shiftId, records: accepted },
        });
      }
    });
    res.json({ accepted: accepted.length });
  })
);

router.get(
  '/api/v1/admin/sheets/review',
  authRequired,
  roles('admin', 'scanning'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT q.sheet_id, q.reason, q.status, s.sheet_serial, s.candidate_id, s.batch_id
         FROM review_queue q JOIN sheets s ON s.id = q.sheet_id
        WHERE q.status = 'open' ORDER BY q.sheet_id LIMIT 500`
    );
    res.json({ review: result.rows });
  })
);

router.post(
  '/api/v1/admin/sheets/:id/review',
  authRequired,
  roles('admin', 'scanning'),
  asyncHandler(async (req, res) => {
    const sheetId = String(req.params.id);
    const { answers, action = 'resolve' } = req.body ?? {};
    const sheet = await pool.query(`SELECT * FROM sheets WHERE id = $1`, [sheetId]);
    if (!sheet.rows[0]) throw notFound('Sheet not found');
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE sheets SET status = $2, answers = COALESCE($3, answers), readable = true, updated_at = now()
          WHERE id = $1`,
        [sheetId, action === 'void' ? 'void' : 'validated', answers ? JSON.stringify(answers) : null]
      );
      await client.query(
        `UPDATE review_queue SET status = 'resolved', resolved_by = $2, resolved_at = now(), resolution = $3
          WHERE sheet_id = $1`,
        [sheetId, req.auth!.sub, JSON.stringify({ action, answers })]
      );
      await appendOutbox(client, 'scanning', {
        type: 'sheet.resolved',
        aggregateType: 'sheet',
        aggregateId: sheetId,
        payload: { sheetId, candidateId: sheet.rows[0].candidate_id, resolvedBy: req.auth!.sub },
      });
    });
    res.json({ ok: true });
  })
);

router.get(
  '/internal/sheets',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const limit = Math.min(Number(req.query.limit ?? 500), 2000);
    const cursor = String(req.query.cursor ?? '00000000-0000-0000-0000-000000000000');
    const result = await pool.query(
      `SELECT s.id, s.candidate_id AS "candidateId", s.shift_id AS "shiftId", s.status,
              s.answers, s.image_sha256 AS "imageSha256", s.batch_id AS "batchId"
         FROM sheets s JOIN scan_batches b ON b.id = s.batch_id
        WHERE b.exam_id = $1 AND s.id > $2
        ORDER BY s.id LIMIT $3`,
      [examId, cursor, limit]
    );
    res.json({
      sheets: result.rows,
      nextCursor: result.rows.length === limit ? result.rows[result.rows.length - 1].id : null,
    });
  })
);

router.get(
  '/internal/sheets/by-ids',
  asyncHandler(async (req, res) => {
    const ids = String(req.query.ids ?? '').split(',').filter(Boolean);
    if (ids.length === 0) return res.json({ sheets: [] });
    const result = await pool.query(
      `SELECT s.id, s.candidate_id AS "candidateId", s.shift_id AS "shiftId", s.status,
              s.answers, s.image_sha256 AS "imageSha256", s.batch_id AS "batchId",
              b.exam_id AS "examId"
         FROM sheets s JOIN scan_batches b ON b.id = s.batch_id
        WHERE s.id = ANY($1::uuid[])`,
      [ids]
    );
    res.json({ sheets: result.rows });
  })
);

router.get(
  '/internal/sheets/stats',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const result = await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE s.status IN ('validated','scored'))::int AS validated,
              count(*) FILTER (WHERE s.status = 'needs_review')::int AS needs_review,
              count(*) FILTER (WHERE s.status = 'corrupt')::int AS corrupt,
              count(*) FILTER (WHERE s.status = 'void')::int AS void
         FROM sheets s JOIN scan_batches b ON b.id = s.batch_id WHERE b.exam_id = $1`,
      [examId]
    );
    res.json(result.rows[0]);
  })
);

router.get(
  '/internal/attendance',
  asyncHandler(async (req, res) => {
    const centreId = String(req.query.centreId ?? '');
    const shiftId = Number(req.query.shiftId ?? 0);
    const result = await pool.query(
      `SELECT candidate_id AS "candidateId", status, effective_at AS "effectiveAt", source_seq AS "sourceSeq"
         FROM attendance_current WHERE centre_id = $1 AND shift_id = $2`,
      [centreId, shiftId]
    );
    res.json({ attendance: result.rows });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const duplicateSerial = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT sheet_serial, shift_id FROM sheets GROUP BY sheet_serial, shift_id HAVING count(*) > 1
       ) x`
    );
    const lost = await pool.query(
      `SELECT count(*)::int AS count FROM scan_batches b
        WHERE b.status = 'completed' AND b.received_sheets < b.expected_sheets`
    );
    res.json({
      ok: duplicateSerial.rows[0].count === 0 && lost.rows[0].count === 0,
      checks: [
        { name: 'I4_no_duplicate_sheet', ok: duplicateSerial.rows[0].count === 0, violations: duplicateSerial.rows[0].count },
        { name: 'I4_no_lost_sheet', ok: lost.rows[0].count === 0, violations: lost.rows[0].count },
      ],
    });
  })
);

const app = createApp({
  name: 'scanning',
  pool,
  routes: router,
  rawRoutes: [
    { path: '/api/v1/hubs/batches/:id/chunks/:serial', handler: uploadChunk },
  ],
});
const server = startHttp(app, servicePort('scanning'), 'scanning');
const relay = startOutboxRelay({ pool, producer: 'scanning', redisUrl: config.redisUrl });

async function shutdown(): Promise<void> {
  logger.info('scanning shutting down');
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
