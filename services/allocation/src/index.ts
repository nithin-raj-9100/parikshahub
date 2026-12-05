import 'dotenv/config';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { from as copyFrom } from 'pg-copy-streams';
import {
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
import { QUEUES } from '@pariksha/contracts';
import {
  allocate,
  ALGORITHM_VERSION,
  type Accessibility,
  type CapacityInput,
  type CandidateInput,
} from './allocator.js';

const { pool } = createDb(databaseUrlFor('allocation'));
await waitForDb(pool);

interface RunRow {
  id: string;
  exam_id: string;
  status: string;
  input_hash: string | null;
  checksum: string | null;
  allocated: number;
  unallocated: number;
  stats: Record<string, unknown>;
  error: string | null;
  kind: string;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: { 'x-internal-token': config.internalToken },
  });
  if (!response.ok) throw new Error(`internal request failed ${response.status}: ${url}`);
  return (await response.json()) as T;
}

async function loadCandidates(examId: string): Promise<{ candidates: CandidateInput[]; cutoff: number }> {
  const candidates: CandidateInput[] = [];
  let cursor = 0;
  let cutoff = 0;
  for (;;) {
    const page = await fetchJson<{
      cutoff: number;
      candidates: Array<{
        applicationId: string;
        candidateId: string;
        applicationNo: string;
        submittedAtUs: string | number;
        accessibility: Accessibility;
        scribe: boolean;
        preferences: string[];
      }>;
      nextCursor: number | null;
    }>(
      `${serviceUrl('application')}/internal/eligible-applicants?examId=${encodeURIComponent(
        examId
      )}&cutoff=${cutoff}&cursor=${cursor}&limit=5000`
    );
    cutoff = page.cutoff;
    for (const c of page.candidates) {
      candidates.push({
        candidateId: c.candidateId,
        applicationId: c.applicationId,
        applicationNo: c.applicationNo,
        submittedAtUs: Number(c.submittedAtUs),
        accessibility: c.accessibility,
        scribe: Boolean(c.scribe),
        preferences: c.preferences,
      });
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { candidates, cutoff };
}

async function loadCapacities(examId: string): Promise<CapacityInput[]> {
  const result = await pool.query(
    `SELECT c.id AS "centreId", c.district_id AS "districtId", cap.shift_id AS "shiftId",
            cap.total_seats AS "totalSeats", cap.ground_floor_seats AS "groundFloorSeats",
            cap.scribe_seats AS "scribeSeats"
       FROM centre_shift_capacity cap
       JOIN centres c ON c.id = cap.centre_id
      WHERE c.status = 'active' AND c.exam_id = $1
      ORDER BY c.id, cap.shift_id`,
    [examId]
  );
  return result.rows.map((row) => ({
    centreId: row.centreId,
    districtId: row.districtId,
    shiftId: row.shiftId,
    totalSeats: row.totalSeats,
    groundFloorSeats: row.groundFloorSeats,
    scribeSeats: row.scribeSeats,
  }));
}

async function updateCounters(client: import('pg').PoolClient, examId: string): Promise<void> {
  await client.query(
    `UPDATE centre_shift_capacity SET allocated_total = 0, allocated_gf = 0, allocated_scribe = 0 WHERE exam_id = $1`,
    [examId]
  );
  await client.query(
    `UPDATE centre_shift_capacity c
        SET allocated_total = x.total,
            allocated_gf = x.gf,
            allocated_scribe = x.scribe
       FROM (
         SELECT centre_id, shift_id, count(*)::int AS total,
                count(*) FILTER (WHERE seat_type IN ('ground_floor','scribe'))::int AS gf,
                count(*) FILTER (WHERE seat_type = 'scribe')::int AS scribe
           FROM seat_allocations
          WHERE status = 'active'
          GROUP BY centre_id, shift_id
       ) x
      WHERE c.centre_id = x.centre_id AND c.shift_id = x.shift_id AND c.exam_id = $1`,
    [examId]
  );
}

async function copySeats(
  client: import('pg').PoolClient,
  runId: string,
  examId: string,
  assignments: Array<{
    candidateId: string;
    applicationId: string;
    centreId: string;
    shiftId: number;
    seatType: string;
    outOfPreference: boolean;
  }>
): Promise<void> {
  if (assignments.length === 0) return;
  const stream = client.query(
    copyFrom(
      `COPY seat_allocations
         (id, run_id, exam_id, candidate_id, application_id, centre_id, shift_id, seat_type, status, out_of_preference, allocated_at)
       FROM STDIN WITH (FORMAT csv)`
    )
  );
  const now = new Date().toISOString();
  for (const a of assignments) {
    const line = `${randomUUID()},${runId},${examId},${a.candidateId},${a.applicationId},${a.centreId},${a.shiftId},${a.seatType},active,${a.outOfPreference},${now}\n`;
    if (!stream.write(line)) await once(stream, 'drain');
  }
  stream.end();
  await once(stream, 'finish');
}

async function runAllocation(runId: string): Promise<void> {
  const runResult = await pool.query<RunRow>('SELECT * FROM allocation_runs WHERE id = $1', [runId]);
  const run = runResult.rows[0];
  if (!run || run.status === 'completed') return;

  await pool.query(
    `UPDATE allocation_runs SET status = 'running', started_at = now() WHERE id = $1`,
    [runId]
  );
  try {
    const { candidates, cutoff } = await loadCandidates(run.exam_id);
    const capacities = await loadCapacities(run.exam_id);
    const result = allocate(candidates, capacities);

    if (!run.input_hash) {
      const prior = await pool.query<{ id: string }>(
        `SELECT id FROM allocation_runs
          WHERE exam_id = $1 AND status = 'completed' AND input_hash = $2 AND id <> $3
          LIMIT 1`,
        [run.exam_id, result.inputHash, runId]
      );
      if (prior.rows[0]) {
        await pool.query(
          `UPDATE allocation_runs SET status = 'completed', input_hash = $2, checksum = $3,
                  allocated = $4, unallocated = $5, stats = $6, finished_at = now()
            WHERE id = $1`,
          [
            runId,
            result.inputHash,
            result.checksum,
            result.assignments.length,
            result.unplaced.length,
            JSON.stringify({ ...result.stats, cutoff, reusedRunId: prior.rows[0].id }),
          ]
        );
        return;
      }
    }

    await withTransaction(pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `allocation:${run.exam_id}`,
      ]);
      await client.query(
        `UPDATE seat_allocations
            SET status = 'superseded', superseded_at = now()
          WHERE exam_id = $1 AND status = 'active'`,
        [run.exam_id]
      );
      await copySeats(client, runId, run.exam_id, result.assignments);
      await updateCounters(client, run.exam_id);
      await client.query(
        `UPDATE allocation_runs
            SET status = $2, input_hash = $3, checksum = $4, allocated = $5, unallocated = $6,
                stats = $7, finished_at = now(), error = NULL
          WHERE id = $1`,
        [
          runId,
          result.stats.accessibilityUnmet > 0 || result.unplaced.length > 0
            ? 'needs_attention'
            : 'completed',
          result.inputHash,
          result.checksum,
          result.assignments.length,
          result.unplaced.length,
          JSON.stringify({ ...result.stats, cutoff, algorithmVersion: ALGORITHM_VERSION }),
        ]
      );
      await appendOutbox(client, 'allocation', {
        type: 'allocation.run.completed',
        aggregateType: 'allocation_run',
        aggregateId: runId,
        payload: {
          runId,
          examId: run.exam_id,
          allocated: result.assignments.length,
          unallocated: result.unplaced.length,
          checksum: result.checksum,
          inputHash: result.inputHash,
        },
      });
    });
    logger.info(
      { runId, allocated: result.assignments.length, unplaced: result.unplaced.length },
      'allocation run completed'
    );
  } catch (error) {
    await pool.query(
      `UPDATE allocation_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`,
      [runId, String(error)]
    );
    throw error;
  }
}

async function runCancellation(cancellationId: string): Promise<void> {
  const cancellation = await pool.query(
    `SELECT * FROM centre_cancellations WHERE id = $1`,
    [cancellationId]
  );
  const row = cancellation.rows[0];
  if (!row || row.status === 'completed') return;

  await pool.query(`UPDATE centre_cancellations SET status = 'running' WHERE id = $1`, [
    cancellationId,
  ]);
  const affected = await pool.query<{
    candidate_id: string;
    application_id: string;
  }>(
    `SELECT candidate_id, application_id FROM seat_allocations
      WHERE centre_id = $1 AND status = 'active'
        AND ($2::int IS NULL OR shift_id = $2::int)`,
    [row.centre_id, row.shift_id]
  );

  const runId = randomUUID();
  await pool.query(
    `INSERT INTO allocation_runs (id, exam_id, status, kind, started_at)
     VALUES ($1,$2,'running','cancellation',now())`,
    [runId, row.exam_id]
  );

  if (affected.rows.length === 0) {
    await pool.query(
      `UPDATE centre_cancellations SET status = 'completed', affected = 0, completed_at = now() WHERE id = $1`,
      [cancellationId]
    );
    return;
  }

  await withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `allocation:${row.exam_id}`,
    ]);
    await client.query(
      `UPDATE seat_allocations SET status = 'superseded', superseded_at = now()
        WHERE centre_id = $1 AND status = 'active'
          AND ($2::int IS NULL OR shift_id = $2::int)`,
      [row.centre_id, row.shift_id]
    );
    if (row.shift_id === null) {
      await client.query(`UPDATE centres SET status = 'cancelled' WHERE id = $1`, [row.centre_id]);
    } else {
      await client.query(
        `UPDATE centre_shift_capacity SET total_seats = 0, ground_floor_seats = 0, scribe_seats = 0
          WHERE centre_id = $1 AND shift_id = $2`,
        [row.centre_id, row.shift_id]
      );
    }
    await updateCounters(client, row.exam_id);
  });

  const ids = affected.rows.map((r) => r.application_id);
  const applicationData = await fetchJson<{
    applications: Array<{
      id: string;
      candidate_id: string;
      application_no: string;
      submitted_at_us: string;
      accessibility: Accessibility;
      scribe: boolean;
    }>;
  }>(`${serviceUrl('application')}/internal/applications?ids=${ids.join(',')}`);

  const candidates: CandidateInput[] = [];
  for (const app of applicationData.applications) {
    const prefs = await fetchJson<{ districtPreferences: string[] }>(
      `${serviceUrl('application')}/internal/applications/${app.id}`
    );
    candidates.push({
      candidateId: app.candidate_id,
      applicationId: app.id,
      applicationNo: app.application_no,
      submittedAtUs: Number(app.submitted_at_us),
      accessibility: app.accessibility,
      scribe: Boolean(app.scribe),
      preferences: prefs.districtPreferences,
    });
  }

  const capacities = await loadCapacities(row.exam_id);
  const remaining = await pool.query<{ centre_id: string; shift_id: number; used: number }>(
    `SELECT centre_id, shift_id, count(*)::int AS used
       FROM seat_allocations WHERE status = 'active'
      GROUP BY centre_id, shift_id`
  );
  const usedMap = new Map(
    remaining.rows.map((r) => [`${r.centre_id}:${r.shift_id}`, r.used])
  );
  const available: CapacityInput[] = capacities
    .filter((c) => !(c.centreId === row.centre_id && (row.shift_id === null || c.shiftId === row.shift_id)))
    .map((c) => {
      const used = usedMap.get(`${c.centreId}:${c.shiftId}`) ?? 0;
      const total = Math.max(0, c.totalSeats - used);
      const gfTotal = Math.max(0, Math.min(c.groundFloorSeats, total));
      return {
        centreId: c.centreId,
        districtId: c.districtId,
        shiftId: c.shiftId,
        totalSeats: total,
        groundFloorSeats: gfTotal,
        scribeSeats: Math.max(0, Math.min(c.scribeSeats, gfTotal)),
      };
    });

  const result = allocate(candidates, available);
  await withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `allocation:${row.exam_id}`,
    ]);
    await copySeats(client, runId, row.exam_id, result.assignments);
    await updateCounters(client, row.exam_id);
    await client.query(
      `UPDATE allocation_runs
          SET status = $2, checksum = $3, allocated = $4, unallocated = $5, stats = $6,
              finished_at = now()
        WHERE id = $1`,
      [
        runId,
        result.unplaced.length === 0 ? 'completed' : 'needs_attention',
        result.checksum,
        result.assignments.length,
        result.unplaced.length,
        JSON.stringify({ ...result.stats, kind: 'cancellation', centreId: row.centre_id }),
      ]
    );
    await client.query(
      `UPDATE centre_cancellations SET status = $2, affected = $3, completed_at = now() WHERE id = $1`,
      [
        cancellationId,
        result.unplaced.length === 0 ? 'completed' : 'needs_attention',
        affected.rows.length,
      ]
    );
    await appendOutbox(client, 'allocation', {
      type: 'centre.reallocated',
      aggregateType: 'centre',
      aggregateId: row.centre_id,
      payload: {
        examId: row.exam_id,
        centreId: row.centre_id,
        moved: result.assignments.length,
        unplaced: result.unplaced.length,
        candidates: result.assignments.map((a) => ({ candidateId: a.candidateId })),
      },
    });
  });
}

const router = Router();

router.post(
  '/api/v1/admin/allocation-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { examId, force = false } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const exam = await pool.query('SELECT id FROM exams WHERE id = $1', [examId]);
    if (!exam.rows[0]) throw notFound('Exam not found');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO allocation_runs (id, exam_id, status, kind) VALUES ($1,$2,'queued','full')`,
      [id, examId]
    );
    await enqueue(QUEUES.allocation, 'run', { runId: id }, { jobId: `alloc-${id}` });
    res.status(202).json({ runId: id, force });
  })
);

router.get(
  '/api/v1/admin/allocation-runs/:id',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query('SELECT * FROM allocation_runs WHERE id = $1', [
      String(req.params.id),
    ]);
    if (!result.rows[0]) throw notFound('Run not found');
    res.json({ run: result.rows[0] });
  })
);

router.get(
  '/api/v1/admin/allocation-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT id, exam_id, status, kind, allocated, unallocated, checksum, created_at, finished_at
         FROM allocation_runs ORDER BY created_at DESC LIMIT 50`
    );
    res.json({ runs: result.rows });
  })
);

router.get(
  '/api/v1/me/allocation',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT s.centre_id, s.shift_id, s.seat_type, s.status, c.code AS centre_code, c.name AS centre_name,
              d.name AS district_name
         FROM seat_allocations s
         JOIN centres c ON c.id = s.centre_id
         JOIN districts d ON d.id = c.district_id
        WHERE s.candidate_id = $1 AND s.status = 'active'
        LIMIT 1`,
      [req.auth!.sub]
    );
    res.json({ allocation: result.rows[0] ?? null });
  })
);

router.get(
  '/api/v1/admin/centres',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT c.id, c.code, c.name, c.status, c.district_id, d.name AS district_name,
              json_agg(json_build_object(
                'shiftId', cap.shift_id, 'totalSeats', cap.total_seats,
                'groundFloorSeats', cap.ground_floor_seats, 'scribeSeats', cap.scribe_seats,
                'allocatedTotal', cap.allocated_total, 'allocatedGf', cap.allocated_gf,
                'allocatedScribe', cap.allocated_scribe
              ) ORDER BY cap.shift_id) AS shifts
         FROM centres c
         JOIN districts d ON d.id = c.district_id
         JOIN centre_shift_capacity cap ON cap.centre_id = c.id
        GROUP BY c.id, d.name
        ORDER BY c.code
        LIMIT 100`
    );
    res.json({ centres: result.rows });
  })
);

router.post(
  '/api/v1/admin/centres/:id/cancel',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const centreId = String(req.params.id);
    const centre = await pool.query('SELECT id, status FROM centres WHERE id = $1', [centreId]);
    if (!centre.rows[0]) throw notFound('Centre not found');
    const { examId, shiftId = null, reason = 'centre cancelled' } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO centre_cancellations (id, exam_id, centre_id, shift_id, reason, status)
       VALUES ($1,$2,$3,$4,$5,'pending')`,
      [id, examId, centreId, shiftId, reason]
    );
    await enqueue(QUEUES.allocation, 'cancel', { cancellationId: id }, { jobId: `cancel-${id}` });
    res.status(202).json({ cancellationId: id });
  })
);

router.get(
  '/api/v1/admin/centre-cancellations/:id',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query('SELECT * FROM centre_cancellations WHERE id = $1', [
      String(req.params.id),
    ]);
    if (!result.rows[0]) throw notFound('Cancellation not found');
    res.json({ cancellation: result.rows[0] });
  })
);

router.get(
  '/internal/allocations',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const limit = Math.min(Number(req.query.limit ?? 500), 2000);
    const cursor = String(req.query.cursor ?? '00000000-0000-0000-0000-000000000000');
    const ids = String(req.query.ids ?? '')
      .split(',')
      .filter(Boolean);
    if (ids.length > 0) {
      const result = await pool.query(
        `SELECT candidate_id AS "candidateId", application_id AS "applicationId",
                centre_id AS "centreId", shift_id AS "shiftId", seat_type AS "seatType"
           FROM seat_allocations WHERE candidate_id = ANY($1::uuid[]) AND status = 'active'`,
        [ids]
      );
      return res.json({ allocations: result.rows });
    }
    const result = await pool.query(
      `SELECT candidate_id AS "candidateId", application_id AS "applicationId",
              centre_id AS "centreId", shift_id AS "shiftId", seat_type AS "seatType"
         FROM seat_allocations
        WHERE exam_id = $1 AND status = 'active' AND candidate_id > $2
        ORDER BY candidate_id LIMIT $3`,
      [examId, cursor, limit]
    );
    res.json({
      allocations: result.rows,
      nextCursor:
        result.rows.length === limit
          ? result.rows[result.rows.length - 1].candidateId
          : null,
    });
  })
);

router.get(
  '/internal/exams/:id',
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT id, name, exam_date AS "examDate" FROM exams WHERE id = $1`,
      [String(req.params.id)]
    );
    if (!result.rows[0]) throw notFound('Exam not found');
    res.json({ exam: result.rows[0] });
  })
);

router.get(
  '/internal/centres/:id',
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT c.id, c.code, c.name, c.district_id AS "districtId", d.name AS "districtName"
         FROM centres c JOIN districts d ON d.id = c.district_id WHERE c.id = $1`,
      [String(req.params.id)]
    );
    if (!result.rows[0]) throw notFound('Centre not found');
    res.json({ centre: result.rows[0] });
  })
);

router.get(
  '/internal/allocations/count',
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const result = await pool.query(
      `SELECT count(*)::int AS count FROM seat_allocations WHERE exam_id = $1 AND status = 'active'`,
      [examId]
    );
    res.json({ count: result.rows[0].count });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const overfill = await pool.query(
      `SELECT count(*)::int AS count FROM centre_shift_capacity
        WHERE allocated_total > total_seats OR allocated_gf > ground_floor_seats
           OR allocated_scribe > scribe_seats`
    );
    const multiple = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT candidate_id FROM seat_allocations WHERE status = 'active'
          GROUP BY candidate_id HAVING count(*) > 1
       ) x`
    );
    const unallocated = await pool.query(
      `SELECT count(*)::int AS count FROM allocation_runs
        WHERE status = 'needs_attention' AND unallocated > 0`
    );
    res.json({
      ok:
        overfill.rows[0].count === 0 &&
        multiple.rows[0].count === 0 &&
        unallocated.rows[0].count === 0,
      checks: [
        { name: 'I2_no_overfill', ok: overfill.rows[0].count === 0, violations: overfill.rows[0].count },
        { name: 'I3_one_active_seat', ok: multiple.rows[0].count === 0, violations: multiple.rows[0].count },
        { name: 'all_runs_fully_allocated', ok: unallocated.rows[0].count === 0, violations: unallocated.rows[0].count },
      ],
    });
  })
);

const app = createApp({ name: 'allocation', pool, routes: router });
const server = startHttp(app, servicePort('allocation'), 'allocation');
const relay = startOutboxRelay({ pool, producer: 'allocation', redisUrl: config.redisUrl });

const worker = createWorker(
  QUEUES.allocation,
  async (job) => {
    const data = job.data as { runId?: string; cancellationId?: string };
    if (job.name === 'cancel' && data.cancellationId) {
      await runCancellation(data.cancellationId);
    } else if (data.runId) {
      await runAllocation(data.runId);
    }
  },
  { concurrency: 1 }
);
logger.info({ worker: 'allocation' }, 'worker started');

async function shutdown(): Promise<void> {
  logger.info('allocation shutting down');
  await worker.close();
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
