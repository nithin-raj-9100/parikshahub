import 'dotenv/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { Redis } from 'ioredis';
import { publishEvent } from '@pariksha/platform';
import {
  Clock,
  EventConsumer,
  asyncHandler,
  authRequired,
  badRequest,
  config,
  createApp,
  createDb,
  databaseUrlFor,
  logger,
  notFound,
  roles,
  servicePort,
  serviceUrl,
  startHttp,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import type { EventEnvelope } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('readmodel'));
await waitForDb(pool);
const clock = new Clock();
const redis = new Redis(config.redisUrl);

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { 'x-internal-token': config.internalToken } });
  if (!response.ok) throw new Error(`internal request failed ${response.status}: ${url}`);
  return (await response.json()) as T;
}

interface Entry {
  candidateId: string;
  rank: number | null;
  postRank: number | null;
  normalised: number | null;
  rawScore: number | null;
  wrong: number | null;
  postId: string;
  departmentId: string | null;
  selected: boolean;
  applicationNo: string;
  name: string;
}

async function pullEntries(revisionId: string): Promise<Entry[]> {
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

async function projectRevision(input: {
  revisionId: string;
  examId: string;
  revisionNo: number;
  status: 'prepared' | 'published';
  reason: string;
  visibleAt: string;
  meritHash: string;
}): Promise<void> {
  const entries = await pullEntries(input.revisionId);
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO revision_lookup
         (revision_id, exam_id, revision_no, status, reason, visible_at, merit_hash, total, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
       ON CONFLICT (revision_id) DO UPDATE SET
         status = CASE WHEN revision_lookup.status = 'published' THEN revision_lookup.status ELSE EXCLUDED.status END,
         reason = EXCLUDED.reason,
         visible_at = CASE WHEN revision_lookup.status = 'published' THEN revision_lookup.visible_at ELSE EXCLUDED.visible_at END,
         merit_hash = EXCLUDED.merit_hash,
         total = EXCLUDED.total,
         updated_at = now()`,
      [
        input.revisionId,
        input.examId,
        input.revisionNo,
        input.status,
        input.reason,
        input.visibleAt,
        input.meritHash,
        entries.length,
      ]
    );
    const ranked = entries.filter((entry) => entry.rank !== null);
    for (let i = 0; i < ranked.length; i += 2000) {
      const batch = ranked.slice(i, i + 2000);
      await client.query(
        `INSERT INTO result_lookup
           (revision_id, candidate_id, rank, normalised, raw_score, wrong, post_id, department_id, selected)
         SELECT $1, unnest($2::uuid[]), unnest($3::int[]), unnest($4::numeric[]),
                unnest($5::numeric[]), unnest($6::int[]), unnest($7::text[]), unnest($8::text[]),
                unnest($9::boolean[])
         ON CONFLICT (revision_id, candidate_id) DO UPDATE SET
           rank = EXCLUDED.rank, normalised = EXCLUDED.normalised, raw_score = EXCLUDED.raw_score,
           wrong = EXCLUDED.wrong, post_id = EXCLUDED.post_id,
           department_id = EXCLUDED.department_id, selected = EXCLUDED.selected`,
        [
          input.revisionId,
          batch.map((e) => e.candidateId),
          batch.map((e) => e.rank),
          batch.map((e) => e.normalised),
          batch.map((e) => e.rawScore),
          batch.map((e) => e.wrong),
          batch.map((e) => e.postId),
          batch.map((e) => e.departmentId),
          batch.map((e) => e.selected),
        ]
      );
      await client.query(
        `INSERT INTO merit_lookup (revision_id, rank, candidate_id, post_id, department_id, normalised)
         SELECT $1, unnest($2::int[]), unnest($3::uuid[]), unnest($4::text[]),
                unnest($5::text[]), unnest($6::numeric[])
         ON CONFLICT (revision_id, rank) DO UPDATE SET
           candidate_id = EXCLUDED.candidate_id, post_id = EXCLUDED.post_id,
           department_id = EXCLUDED.department_id, normalised = EXCLUDED.normalised`,
        [
          input.revisionId,
          batch.map((e) => e.rank),
          batch.map((e) => e.candidateId),
          batch.map((e) => e.postId),
          batch.map((e) => e.departmentId),
          batch.map((e) => e.normalised),
        ]
      );
    }
  });
}

async function computeHash(revisionId: string): Promise<string> {
  const result = await pool.query<{ hash: string }>(
    `SELECT md5(string_agg(candidate_id::text || ':' || COALESCE(rank,0)::text || ':' ||
            COALESCE(normalised,0)::text, ',' ORDER BY rank NULLS LAST)) AS hash
       FROM result_lookup WHERE revision_id = $1`,
    [revisionId]
  );
  return result.rows[0]?.hash ?? '';
}

function verifyToken(token: string): { cardId: string } | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = createHmac('sha256', config.qrSigningKey).update(payload).digest('base64url');
  if (
    expected.length !== signature.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  ) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      v: number;
      c: string;
      k: string;
    };
    if (decoded.v !== 1 || decoded.k !== config.qrKeyId) return null;
    return { cardId: decoded.c };
  } catch {
    return null;
  }
}

const router = Router();

router.get(
  '/api/v1/me/results',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT e.*, r.exam_id, r.revision_no, r.status, r.reason, r.visible_at, r.merit_hash
         FROM result_lookup e JOIN revision_lookup r ON r.revision_id = e.revision_id
        WHERE e.candidate_id = $1
        ORDER BY r.revision_no DESC LIMIT 1`,
      [req.auth!.sub]
    );
    if (!result.rows[0]) {
      const anyRevision = await pool.query(
        `SELECT revision_id, exam_id, revision_no, status, visible_at FROM revision_lookup
          ORDER BY revision_no DESC LIMIT 1`
      );
      if (anyRevision.rows[0] && anyRevision.rows[0].status !== 'published') {
        res.status(425).json({
          error: { code: 'NOT_YET_PUBLISHED', message: 'Result is not yet published' },
          announcedAt: anyRevision.rows[0].visible_at,
        });
        return;
      }
      throw notFound('No result found');
    }
    const row = result.rows[0];
    const now = await clock.nowMs();
    if (row.status !== 'published' || new Date(row.visible_at).getTime() > now) {
      res.status(425).json({
        error: { code: 'NOT_YET_PUBLISHED', message: 'Result is not yet published' },
        announcedAt: row.visible_at,
      });
      return;
    }
    const history = await pool.query(
      `SELECT revision_id, revision_no, status, reason, visible_at, merit_hash
         FROM revision_lookup WHERE exam_id = $1 ORDER BY revision_no DESC`,
      [row.exam_id]
    );
    res.json({
      result: {
        rank: row.rank,
        normalised: row.normalised,
        rawScore: row.raw_score,
        wrong: row.wrong,
        postId: row.post_id,
        selected: row.selected,
      },
      revision: {
        revisionNo: row.revision_no,
        reason: row.reason,
        visibleAt: row.visible_at,
        meritHash: row.merit_hash,
      },
      history: history.rows,
    });
  })
);

router.get(
  '/api/v1/me/results/:revisionNo/explanations',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const revision = await pool.query(
      `SELECT * FROM revision_lookup WHERE revision_no = $1 ORDER BY revision_no DESC LIMIT 1`,
      [Number(req.params.revisionNo)]
    );
    if (!revision.rows[0]) throw notFound('Revision not found');
    try {
      const explanation = await fetchJson(
        `${serviceUrl('scoring')}/internal/result-revisions/${
          revision.rows[0].revision_id
        }/explanations/${req.auth!.sub}`
      );
      res.json(explanation);
    } catch {
      const stored = await pool.query(
        `SELECT payload FROM explanations WHERE revision_id = $1 AND candidate_id = $2`,
        [revision.rows[0].revision_id, req.auth!.sub]
      );
      if (!stored.rows[0]) throw notFound('Explanation unavailable');
      res.json(stored.rows[0].payload);
    }
  })
);

router.get(
  '/api/v1/public/verify/:token',
  asyncHandler(async (req, res) => {
    const token = decodeURIComponent(String(req.params.token));
    const parsed = verifyToken(token);
    if (!parsed) {
      res.status(400).json({ valid: false, status: 'invalid_token' });
      return;
    }
    const card = await pool.query(
      `SELECT * FROM qr_lookup WHERE card_id = $1`,
      [parsed.cardId]
    );
    if (!card.rows[0]) {
      res.status(404).json({ valid: false, status: 'unknown_card' });
      return;
    }
    const row = card.rows[0];
    res.json({
      valid: row.status === 'ready',
      status: row.status,
      reason: row.reason,
      examId: row.exam_id,
      centreId: row.centre_id,
      shiftId: row.shift_id,
      cardVersion: row.version,
    });
  })
);

router.get(
  '/api/v1/public/verify',
  asyncHandler(async (req, res) => {
    const token = String(req.query.token ?? '');
    const parsed = verifyToken(token);
    if (!parsed) {
      res.status(400).json({ valid: false, status: 'invalid_token' });
      return;
    }
    const card = await pool.query(`SELECT * FROM qr_lookup WHERE card_id = $1`, [parsed.cardId]);
    if (!card.rows[0]) {
      res.status(404).json({ valid: false, status: 'unknown_card' });
      return;
    }
    const row = card.rows[0];
    res.json({
      valid: row.status === 'ready',
      status: row.status,
      reason: row.reason,
      examId: row.exam_id,
      centreId: row.centre_id,
      shiftId: row.shift_id,
      cardVersion: row.version,
    });
  })
);

router.post(
  '/api/v1/admin/compat/publish',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const revisionId = String(req.body?.revisionId ?? '');
    const revision = await pool.query(`SELECT * FROM revision_lookup WHERE revision_id = $1`, [
      revisionId,
    ]);
    if (!revision.rows[0]) throw notFound('Revision not projected');
    const row = revision.rows[0];
    const base = {
      revisionId,
      examId: row.exam_id,
      revisionNo: row.revision_no,
      visibleAt: row.visible_at,
      meritHash: row.merit_hash,
      totalCandidates: row.total,
      reason: 'compatibility probe',
    };
    const envelope = (version: number) => ({
      id: `evt_compat_${version}_${revisionId}`,
      type: 'result.revision.published' as const,
      version,
      occurredAt: new Date().toISOString(),
      producer: 'scoring' as const,
      aggregateType: 'result_revision',
      aggregateId: revisionId,
      correlationId: `compat-${revisionId}`,
      payload: version === 2 ? { ...base, selectionCount: row.total, changedCandidates: 0 } : base,
    });
    await publishEvent(redis, envelope(1));
    await publishEvent(redis, envelope(2));
    res.json({ ok: true, published: [1, 2] });
  })
);

router.get(
  '/api/v1/admin/readmodels/status',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const revisions = await pool.query(
      `SELECT revision_id, exam_id, revision_no, status, visible_at, total, updated_at
         FROM revision_lookup ORDER BY revision_no DESC LIMIT 20`
    );
    const cards = await pool.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'ready')::int AS ready
         FROM card_lookup`
    );
    res.json({ revisions: revisions.rows, cards: cards.rows[0] });
  })
);

router.post(
  '/api/v1/admin/readmodels/rebuild',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const revisionId = String(req.body?.revisionId ?? '');
    if (!revisionId) throw badRequest('revisionId is required');
    const revision = await pool.query(`SELECT * FROM revision_lookup WHERE revision_id = $1`, [
      revisionId,
    ]);
    if (!revision.rows[0]) throw notFound('Revision not projected');
    await withTransaction(pool, async (client) => {
      await client.query(`DELETE FROM result_lookup WHERE revision_id = $1`, [revisionId]);
      await client.query(`DELETE FROM merit_lookup WHERE revision_id = $1`, [revisionId]);
    });
    await projectRevision({
      revisionId,
      examId: revision.rows[0].exam_id,
      revisionNo: revision.rows[0].revision_no,
      status: revision.rows[0].status === 'published' ? 'published' : 'prepared',
      reason: revision.rows[0].reason,
      visibleAt: revision.rows[0].visible_at,
      meritHash: revision.rows[0].merit_hash,
    });
    const actual = await computeHash(revisionId);
    res.json({
      rebuilt: true,
      expected: revision.rows[0].merit_hash,
      actual,
      match: actual === revision.rows[0].merit_hash,
    });
  })
);

router.get(
  '/api/v1/admin/clock',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    res.json({ offsetMs: await clock.getOffset(), now: await clock.nowIso() });
  })
);

router.post(
  '/api/v1/admin/clock',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    if (req.body?.reset) await clock.reset();
    else if (typeof req.body?.advanceMs === 'number') await clock.advance(req.body.advanceMs);
    else if (typeof req.body?.offsetMs === 'number') await clock.setOffset(req.body.offsetMs);
    else throw badRequest('offsetMs, advanceMs or reset is required');
    res.json({ offsetMs: await clock.getOffset(), now: await clock.nowIso() });
  })
);

router.get(
  '/api/v1/admin/invariants',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const services = [
      'allocation',
      'admitcard',
      'scanning',
      'scoring',
      'notification',
      'application',
      'payment',
    ] as const;
    const checks: Array<Record<string, unknown>> = [];
    for (const service of services) {
      try {
        const result = await fetchJson<{ ok: boolean; checks: unknown[] }>(
          `${serviceUrl(service)}/internal/invariants`
        );
        checks.push({ service, ok: result.ok, checks: result.checks });
      } catch (error) {
        checks.push({ service, ok: false, error: String(error) });
      }
    }
    const readmodelChecks = await pool.query(
      `SELECT count(*)::int AS count FROM revision_lookup r
        WHERE r.status = 'published' AND r.total = 0`
    );
    checks.push({
      service: 'readmodel',
      ok: readmodelChecks.rows[0].count === 0,
      checks: [
        {
          name: 'published_revision_has_rows',
          ok: readmodelChecks.rows[0].count === 0,
          violations: readmodelChecks.rows[0].count,
        },
      ],
    });
    res.json({ ok: checks.every((c) => c.ok), services: checks });
  })
);

router.get(
  '/api/v1/admin/traces/:traceId',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const traceId = String(req.params.traceId);
    const own = await pool.query(
      `SELECT trace_id, service, span, detail, created_at FROM trace_events
        WHERE trace_id = $1 ORDER BY id`,
      [traceId]
    );
    const events: unknown[] = [...own.rows];
    const services = [
      'identity',
      'application',
      'payment',
      'allocation',
      'admitcard',
      'scanning',
      'scoring',
      'notification',
    ] as const;
    for (const service of services) {
      try {
        const result = await fetchJson<{ events: unknown[] }>(
          `${serviceUrl(service)}/internal/trace/${traceId}`
        );
        events.push(...result.events);
      } catch {
        // a service being down must not hide the rest of the trace
      }
    }
    res.json({ traceId, events });
  })
);

router.get(
  '/api/v1/admin/traces',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT trace_id, min(created_at) AS first_seen, max(created_at) AS last_seen, count(*)::int AS spans
         FROM trace_events GROUP BY trace_id ORDER BY last_seen DESC LIMIT 100`
    );
    res.json({ traces: result.rows });
  })
);

const app = createApp({ name: 'readmodel', pool, routes: router });
const server = startHttp(app, servicePort('readmodel'), 'readmodel');

async function logEvent(client: import('pg').PoolClient, event: EventEnvelope): Promise<void> {
  await client.query(
    `INSERT INTO event_log (event_id, type, version, producer, aggregate_id, payload, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      event.id,
      event.type,
      event.version,
      event.producer,
      event.aggregateId,
      JSON.stringify(event.payload),
      event.occurredAt,
    ]
  );
}

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:readmodel',
  consumer: 'readmodel-1',
  handlers: {
    'result.revision.prepared': async (event: EventEnvelope, client) => {
      await logEvent(client, event);
      const payload = event.payload as {
        revisionId: string;
        examId: string;
        revisionNo: number;
        visibleAt: string;
        meritHash: string;
        reason?: string;
      };
      await projectRevision({
        revisionId: payload.revisionId,
        examId: payload.examId,
        revisionNo: payload.revisionNo,
        status: 'prepared',
        reason: payload.reason ?? 'result revision',
        visibleAt: payload.visibleAt,
        meritHash: payload.meritHash,
      });
    },
    'result.revision.published': async (event: EventEnvelope, client) => {
      await logEvent(client, event);
      const payload = event.payload as {
        revisionId: string;
        examId: string;
        revisionNo: number;
        visibleAt: string;
        meritHash: string;
        reason: string;
      };
      const existing = await client.query(
        `SELECT 1 FROM result_lookup WHERE revision_id = $1 LIMIT 1`,
        [payload.revisionId]
      );
      if (!existing.rows[0]) {
        await projectRevision({
          revisionId: payload.revisionId,
          examId: payload.examId,
          revisionNo: payload.revisionNo,
          status: 'published',
          reason: payload.reason,
          visibleAt: payload.visibleAt,
          meritHash: payload.meritHash,
        });
      }
      await client.query(
        `UPDATE revision_lookup
            SET status = 'published', visible_at = $2, updated_at = now()
          WHERE revision_id = $1`,
        [payload.revisionId, payload.visibleAt]
      );
      await client.query(
        `UPDATE revision_lookup SET status = 'superseded'
          WHERE exam_id = $1 AND revision_no < $2 AND status = 'published'`,
        [payload.examId, payload.revisionNo]
      );
    },
    'admit_card.batch.generated': async (event: EventEnvelope, client) => {
      await logEvent(client, event);
      const payload = event.payload as {
        examId: string;
        cards: Array<{
          cardId: string;
          candidateId: string;
          version: number;
          objectKey: string;
          centreId: string;
          shiftId: number;
        }>;
      };
      for (const card of payload.cards) {
        await client.query(
          `INSERT INTO card_lookup
             (candidate_id, exam_id, card_id, version, status, centre_id, shift_id, object_key, updated_at)
           VALUES ($1,$2,$3,$4,'ready',$5,$6,$7,now())
           ON CONFLICT (candidate_id, exam_id) DO UPDATE SET
             card_id = EXCLUDED.card_id, version = EXCLUDED.version, status = 'ready',
             centre_id = EXCLUDED.centre_id, shift_id = EXCLUDED.shift_id,
             object_key = EXCLUDED.object_key, updated_at = now()`,
          [
            card.candidateId,
            payload.examId,
            card.cardId,
            card.version,
            card.centreId,
            card.shiftId,
            card.objectKey,
          ]
        );
        await client.query(
          `INSERT INTO qr_lookup
             (card_id, candidate_id, exam_id, centre_id, shift_id, version, status, reason, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'ready',NULL,now())
           ON CONFLICT (card_id) DO UPDATE SET status = 'ready', reason = NULL, updated_at = now()`,
          [
            card.cardId,
            card.candidateId,
            payload.examId,
            card.centreId,
            card.shiftId,
            card.version,
          ]
        );
      }
    },
    'admit_card.reissued': async (event: EventEnvelope, client) => {
      await logEvent(client, event);
      const payload = event.payload as {
        cardId: string;
        oldCardId?: string;
        candidateId: string;
        examId: string;
        version: number;
        objectKey: string;
        reason: string;
      };
      if (payload.oldCardId) {
        await client.query(
          `UPDATE qr_lookup SET status = 'superseded', reason = $2, updated_at = now()
            WHERE card_id = $1`,
          [payload.oldCardId, payload.reason]
        );
      }
      await client.query(
        `INSERT INTO card_lookup
           (candidate_id, exam_id, card_id, version, status, updated_at)
         VALUES ($1,$2,$3,$4,'ready',now())
         ON CONFLICT (candidate_id, exam_id) DO UPDATE SET
           card_id = EXCLUDED.card_id, version = EXCLUDED.version, status = 'ready', updated_at = now()`,
        [payload.candidateId, payload.examId, payload.cardId, payload.version]
      );
      await client.query(
        `INSERT INTO qr_lookup
           (card_id, candidate_id, exam_id, version, status, reason, updated_at)
         VALUES ($1,$2,$3,$4,'ready',NULL,now())
         ON CONFLICT (card_id) DO UPDATE SET status = 'ready', reason = NULL, updated_at = now()`,
        [payload.cardId, payload.candidateId, payload.examId, payload.version]
      );
    },
    'admit_card.invalidated': async (event: EventEnvelope, client) => {
      await logEvent(client, event);
      const payload = event.payload as {
        cardId: string;
        candidateId: string;
        examId: string;
        reason: string;
      };
      await client.query(
        `UPDATE qr_lookup SET status = 'invalid', reason = $2, updated_at = now() WHERE card_id = $1`,
        [payload.cardId, payload.reason]
      );
      await client.query(
        `UPDATE card_lookup SET status = 'invalid', updated_at = now()
          WHERE candidate_id = $1 AND exam_id = $2`,
        [payload.candidateId, payload.examId]
      );
    },
  },
});
await consumer.start();

async function shutdown(): Promise<void> {
  logger.info('readmodel shutting down');
  await consumer.stop();
  await server.close();
  await clock.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
