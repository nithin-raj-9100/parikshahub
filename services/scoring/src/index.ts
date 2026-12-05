import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import {
  EventConsumer,
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
  conflict,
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
import { scoreAnswers, type KeyItem, type QuestionResult } from './score.js';

const { pool } = createDb(databaseUrlFor('scoring'));
await waitForDb(pool);

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { 'x-internal-token': config.internalToken } });
  if (!response.ok) throw new Error(`internal request failed ${response.status}: ${url}`);
  return (await response.json()) as T;
}

interface ReleaseRow {
  id: string;
  exam_id: string;
  version_no: number;
  status: string;
  reason: string | null;
}

async function activeRelease(examId: string): Promise<ReleaseRow | null> {
  const result = await pool.query<ReleaseRow>(
    `SELECT * FROM key_releases WHERE exam_id = $1 AND status = 'active'
      ORDER BY version_no DESC LIMIT 1`,
    [examId]
  );
  return result.rows[0] ?? null;
}

async function releaseKeys(
  releaseId: string
): Promise<Map<number, { keyId: string; items: KeyItem[] }>> {
  const result = await pool.query(
    `SELECT kri.shift_id, kri.key_id, aki.question_no, aki.correct_options, aki.dropped
       FROM key_release_items kri
       JOIN answer_key_items aki ON aki.key_id = kri.key_id
      WHERE kri.release_id = $1
      ORDER BY kri.shift_id, aki.question_no`,
    [releaseId]
  );
  const map = new Map<number, { keyId: string; items: KeyItem[] }>();
  for (const row of result.rows) {
    let entry = map.get(row.shift_id);
    if (!entry) {
      entry = { keyId: row.key_id, items: [] };
      map.set(row.shift_id, entry);
    }
    entry.items.push({
      questionNo: row.question_no,
      correctOptions: Array.isArray(row.correct_options)
        ? row.correct_options.map(String)
        : [],
      dropped: Boolean(row.dropped),
    });
  }
  return map;
}

async function refreshRun(runId: string): Promise<{ completed: boolean; examId: string; reason: string }> {
  const result = await pool.query(
    `UPDATE scoring_runs r
        SET scored = x.processed, failed = x.failed,
            status = CASE WHEN x.pending = 0 AND x.processing = 0 THEN 'completed' ELSE 'running' END,
            finished_at = CASE WHEN x.pending = 0 AND x.processing = 0 THEN now() ELSE r.finished_at END,
            checksum = CASE WHEN x.pending = 0 AND x.processing = 0 THEN (
              SELECT md5(string_agg(sf.sheet_id::text || ':' || sf.raw_score::text, ',' ORDER BY sf.sheet_id))
                FROM score_facts sf
                JOIN key_release_items kri ON kri.release_id = r.key_release_id AND kri.key_id = sf.key_id
            ) ELSE r.checksum END
       FROM (
         SELECT count(*) FILTER (WHERE status = 'processed')::int AS processed,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'processing')::int AS processing
           FROM scoring_run_items WHERE run_id = $1
       ) x
      WHERE r.id = $1
      RETURNING r.id, r.status, r.exam_id, r.reason`,
    [runId]
  );
  const row = result.rows[0];
  return { completed: row?.status === 'completed', examId: row?.exam_id, reason: row?.reason };
}

async function createRun(
  examId: string,
  releaseId: string,
  sheetIds: string[],
  reason: string
): Promise<string | null> {
  if (sheetIds.length === 0) return null;
  const runId = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO scoring_runs (id, exam_id, key_release_id, reason, total)
       VALUES ($1,$2,$3,$4,$5)`,
      [runId, examId, releaseId, reason, sheetIds.length]
    );
    await client.query(
      `INSERT INTO scoring_run_items (run_id, sheet_id)
       SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
      [runId, sheetIds]
    );
  });
  const queue = reason.startsWith('key revision') ? QUEUES.scanRescore : QUEUES.scanScore;
  for (let i = 0; i < sheetIds.length; i += 500) {
    const batch = sheetIds.slice(i, i + 500);
    await enqueue(
      queue,
      'score',
      { runId, sheetIds: batch },
      { jobId: `score-${runId}-${batch[0]}` }
    );
  }
  return runId;
}

async function scoreSheets(runId: string, sheetIds: string[]): Promise<void> {
  const runResult = await pool.query(
    `SELECT r.*, kr.exam_id FROM scoring_runs r JOIN key_releases kr ON kr.id = r.key_release_id WHERE r.id = $1`,
    [runId]
  );
  const run = runResult.rows[0];
  if (!run) return;
  const keys = await releaseKeys(run.key_release_id);
  const sheets = await fetchJson<{
    sheets: Array<{
      id: string;
      candidateId: string;
      shiftId: number;
      status: string;
      answers: unknown;
      imageSha256: string | null;
    }>;
  }>(`${serviceUrl('scanning')}/internal/sheets/by-ids?ids=${sheetIds.join(',')}`);
  const byId = new Map(sheets.sheets.map((s) => [s.id, s]));
  const attendance = await pool.query<{ candidate_id: string; status: string }>(
    `SELECT candidate_id, status FROM attendance_current WHERE candidate_id = ANY($1::uuid[])`,
    [sheets.sheets.map((s) => s.candidateId)]
  );
  const attendanceMap = new Map(attendance.rows.map((r) => [r.candidate_id, r.status]));

  const factRows: Array<{
    id: string;
    sheetId: string;
    candidateId: string;
    shiftId: number;
    keyId: string;
    imageSha256: string | null;
    outcomes: string;
    correct: number;
    wrong: number;
    blank: number;
    dropped: number;
    raw: number;
  }> = [];
  const dispositions: Array<{
    sheetId: string;
    candidateId: string;
    shiftId: number;
    status: string;
    keyId?: string;
  }> = [];
  const itemStatuses: Array<[string, string]> = [];

  for (const sheetId of sheetIds) {
    const sheet = byId.get(sheetId);
    if (!sheet) {
      itemStatuses.push([sheetId, 'failed']);
      continue;
    }
    if (['needs_review', 'corrupt', 'void'].includes(sheet.status)) {
      dispositions.push({
        sheetId,
        candidateId: sheet.candidateId,
        shiftId: sheet.shiftId,
        status: sheet.status,
      });
      itemStatuses.push([sheetId, 'skipped']);
      continue;
    }
    if (attendanceMap.get(sheet.candidateId) === 'absent') {
      dispositions.push({
        sheetId,
        candidateId: sheet.candidateId,
        shiftId: sheet.shiftId,
        status: 'absent',
      });
      itemStatuses.push([sheetId, 'skipped']);
      continue;
    }
    const key = keys.get(sheet.shiftId);
    if (!key) {
      itemStatuses.push([sheetId, 'failed']);
      continue;
    }
    const scored = scoreAnswers(sheet.answers, key.items);
    factRows.push({
      id: randomUUID(),
      sheetId,
      candidateId: sheet.candidateId,
      shiftId: sheet.shiftId,
      keyId: key.keyId,
      imageSha256: sheet.imageSha256,
      outcomes: JSON.stringify(scored.outcomes),
      correct: scored.correct,
      wrong: scored.wrong,
      blank: scored.blank,
      dropped: scored.dropped,
      raw: scored.raw,
    });
    dispositions.push({
      sheetId,
      candidateId: sheet.candidateId,
      shiftId: sheet.shiftId,
      status: 'scored',
      keyId: key.keyId,
    });
    itemStatuses.push([sheetId, 'processed']);
  }

  await withTransaction(pool, async (client) => {
    const factIdBySheet = new Map<string, string>();
    if (factRows.length > 0) {
      await client.query(
        `INSERT INTO score_facts
           (id, sheet_id, candidate_id, shift_id, key_id, image_sha256, outcomes, correct, wrong,
            blank, dropped, raw_score, scoring_run_id)
         SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]), unnest($4::int[]),
                unnest($5::uuid[]), unnest($6::text[]), unnest($7::jsonb[]), unnest($8::int[]),
                unnest($9::int[]), unnest($10::int[]), unnest($11::int[]), unnest($12::numeric[]),
                $13
         ON CONFLICT (sheet_id, key_id) DO NOTHING`,
        [
          factRows.map((f) => f.id),
          factRows.map((f) => f.sheetId),
          factRows.map((f) => f.candidateId),
          factRows.map((f) => f.shiftId),
          factRows.map((f) => f.keyId),
          factRows.map((f) => f.imageSha256),
          factRows.map((f) => f.outcomes),
          factRows.map((f) => f.correct),
          factRows.map((f) => f.wrong),
          factRows.map((f) => f.blank),
          factRows.map((f) => f.dropped),
          factRows.map((f) => f.raw),
          runId,
        ]
      );
      const facts = await client.query<{ id: string; sheet_id: string; key_id: string }>(
        `SELECT id, sheet_id, key_id FROM score_facts WHERE sheet_id = ANY($1::uuid[])`,
        [factRows.map((f) => f.sheetId)]
      );
      for (const fact of facts.rows) factIdBySheet.set(fact.sheet_id, fact.id);
    }

    if (dispositions.length > 0) {
      await client.query(
        `INSERT INTO sheet_dispositions
           (sheet_id, exam_id, candidate_id, shift_id, status, score_fact_id, updated_at)
         SELECT unnest($1::uuid[]), $2, unnest($3::uuid[]), unnest($4::int[]),
                unnest($5::text[]), unnest($6::uuid[]), now()
         ON CONFLICT (sheet_id) DO UPDATE
           SET status = EXCLUDED.status, score_fact_id = EXCLUDED.score_fact_id, updated_at = now()`,
        [
          dispositions.map((d) => d.sheetId),
          run.exam_id,
          dispositions.map((d) => d.candidateId),
          dispositions.map((d) => d.shiftId),
          dispositions.map((d) => d.status),
          dispositions.map((d) => factIdBySheet.get(d.sheetId) ?? null),
        ]
      );
    }

    if (itemStatuses.length > 0) {
      await client.query(
        `UPDATE scoring_run_items i SET status = x.status
           FROM (SELECT unnest($2::uuid[]) AS sheet_id, unnest($3::text[]) AS status) x
          WHERE i.run_id = $1 AND i.sheet_id = x.sheet_id`,
        [runId, itemStatuses.map((i) => i[0]), itemStatuses.map((i) => i[1])]
      );
    }
  });

  const refreshed = await refreshRun(runId);
  if (refreshed.completed && refreshed.reason.startsWith('key revision')) {
    const exists = await pool.query(
      `SELECT 1 FROM normalisation_versions WHERE exam_id = $1 AND key_release_id = $2 AND reason = $3`,
      [refreshed.examId, run.key_release_id, `auto:${runId}`]
    );
    if (!exists.rows[0]) {
      await computeNormalisation(refreshed.examId, `auto:${runId}`);
    }
  }
}

async function computeNormalisation(examId: string, reason: string): Promise<string> {
  const release = await activeRelease(examId);
  if (!release) throw conflict('No active key release');
  const stats = await pool.query<{
    shift_id: number;
    n: number;
    mean: number;
    sd: number;
  }>(
    `WITH facts AS (
       SELECT sf.candidate_id, sf.shift_id, sf.raw_score
         FROM score_facts sf
         JOIN key_release_items kri ON kri.release_id = $1 AND kri.key_id = sf.key_id
         JOIN sheet_dispositions d ON d.sheet_id = sf.sheet_id AND d.status = 'scored'
     )
     SELECT shift_id, count(*)::int AS n, avg(raw_score)::float8 AS mean, stddev_pop(raw_score)::float8 AS sd
       FROM facts GROUP BY shift_id ORDER BY shift_id`,
    [release.id]
  );
  const overall = await pool.query<{ n: number; mean: number; sd: number }>(
    `WITH facts AS (
       SELECT sf.candidate_id, sf.shift_id, sf.raw_score
         FROM score_facts sf
         JOIN key_release_items kri ON kri.release_id = $1 AND kri.key_id = sf.key_id
         JOIN sheet_dispositions d ON d.sheet_id = sf.sheet_id AND d.status = 'scored'
     )
     SELECT count(*)::int AS n, avg(raw_score)::float8 AS mean, stddev_pop(raw_score)::float8 AS sd FROM facts`,
    [release.id]
  );
  if (!overall.rows[0] || overall.rows[0].n === 0) throw conflict('No scored sheets to normalise');
  const version = await pool.query<{ version: number }>(
    `SELECT COALESCE(MAX(version_no), 0)::int AS version FROM normalisation_versions
      WHERE exam_id = $1 AND key_release_id = $2`,
    [examId, release.id]
  );
  const normalisationId = randomUUID();
  const statsJson = {
    shifts: Object.fromEntries(
      stats.rows.map((row) => [
        String(row.shift_id),
        { count: row.n, mean: row.mean, sd: row.sd },
      ])
    ),
    overall: { count: overall.rows[0].n, mean: overall.rows[0].mean, sd: overall.rows[0].sd },
  };
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO normalisation_versions
         (id, exam_id, key_release_id, version_no, status, stats, reason)
       VALUES ($1,$2,$3,$4,'active',$5,$6)`,
      [normalisationId, examId, release.id, version.rows[0].version + 1, JSON.stringify(statsJson), reason]
    );
    await client.query(
      `WITH facts AS (
         SELECT sf.candidate_id, sf.shift_id, sf.raw_score
           FROM score_facts sf
           JOIN key_release_items kri ON kri.release_id = $1 AND kri.key_id = sf.key_id
           JOIN sheet_dispositions d ON d.sheet_id = sf.sheet_id AND d.status = 'scored'
       ), stats AS (
         SELECT shift_id, avg(raw_score)::float8 AS mean, stddev_pop(raw_score)::float8 AS sd
           FROM facts GROUP BY shift_id
       ), overall AS (
         SELECT avg(raw_score)::float8 AS mean, stddev_pop(raw_score)::float8 AS sd FROM facts
       )
       INSERT INTO normalised_scores (normalisation_id, candidate_id, shift_id, raw_score, normalised)
       SELECT $2, f.candidate_id, f.shift_id, f.raw_score,
              CASE WHEN s.sd IS NULL OR s.sd = 0 THEN round(o.mean::numeric, 2)
                   ELSE round((((f.raw_score - s.mean) / s.sd) * o.sd + o.mean)::numeric, 2) END
         FROM facts f JOIN stats s USING (shift_id) CROSS JOIN overall o`,
      [release.id, normalisationId]
    );
    await appendOutbox(client, 'scoring', {
      type: 'scoring.normalisation.activated',
      aggregateType: 'normalisation',
      aggregateId: normalisationId,
      payload: {
        normalisationId,
        examId,
        keyReleaseId: release.id,
        versionNo: version.rows[0].version + 1,
        stats: statsJson,
        reason,
      },
    });
  });
  logger.info({ examId, normalisationId }, 'normalisation computed');
  return normalisationId;
}

async function syncCandidateMeta(examId: string): Promise<void> {
  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await fetchJson<{
      candidates: Array<{
        candidateId: string;
        applicationNo: string;
        name: string;
        dob: string;
        postId: string;
        departmentId: string | null;
      }>;
      nextCursor: string | null;
    }>(
      `${serviceUrl('application')}/internal/candidates/meta?examId=${encodeURIComponent(
        examId
      )}&cursor=${cursor}&limit=5000`
    );
    if (page.candidates.length === 0) break;
    await pool.query(
      `INSERT INTO candidate_meta (candidate_id, application_no, name, dob, post_id, department_id)
       SELECT unnest($1::uuid[]), unnest($2::text[]), unnest($3::text[]), unnest($4::date[]),
              unnest($5::text[]), unnest($6::text[])
       ON CONFLICT (candidate_id) DO UPDATE
         SET application_no = EXCLUDED.application_no, name = EXCLUDED.name, dob = EXCLUDED.dob,
             post_id = EXCLUDED.post_id, department_id = EXCLUDED.department_id, updated_at = now()`,
      [
        page.candidates.map((c) => c.candidateId),
        page.candidates.map((c) => c.applicationNo),
        page.candidates.map((c) => c.name),
        page.candidates.map((c) => c.dob),
        page.candidates.map((c) => c.postId),
        page.candidates.map((c) => c.departmentId),
      ]
    );
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
}

async function buildRevision(
  examId: string,
  reason: string,
  visibleAt?: string
): Promise<{ id: string; revisionNo: number }> {
  const release = await activeRelease(examId);
  if (!release) throw conflict('No active key release');
  const normalisation = await pool.query<{ id: string }>(
    `SELECT id FROM normalisation_versions
      WHERE exam_id = $1 AND key_release_id = $2 AND status = 'active'
      ORDER BY version_no DESC LIMIT 1`,
    [examId, release.id]
  );
  if (!normalisation.rows[0]) throw conflict('No active normalisation');
  await syncCandidateMeta(examId);
  const keyIds = (
    await pool.query<{ key_id: string }>(`SELECT key_id FROM key_release_items WHERE release_id = $1`, [
      release.id,
    ])
  ).rows.map((r) => r.key_id);
  const max = await pool.query<{ n: number }>(
    `SELECT COALESCE(MAX(revision_no), 0)::int AS n FROM result_revisions WHERE exam_id = $1`,
    [examId]
  );
  const revisionNo = max.rows[0].n + 1;
  const revisionId = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO result_revisions
         (id, exam_id, revision_no, status, reason, visible_at, merit_hash, normalisation_id)
       VALUES ($1,$2,$3,'prepared',$4,$5,'',$6)`,
      [revisionId, examId, revisionNo, reason, visibleAt ?? new Date().toISOString(), normalisation.rows[0].id]
    );
    await client.query(
      `WITH ranked AS (
         SELECT ns.candidate_id, ns.normalised, ns.raw_score, sf.wrong,
                cm.dob, cm.application_no, cm.post_id, cm.department_id,
                ROW_NUMBER() OVER (
                  ORDER BY ns.normalised DESC, sf.wrong ASC, cm.dob ASC, cm.application_no ASC
                ) AS rank,
                ROW_NUMBER() OVER (
                  PARTITION BY cm.post_id
                  ORDER BY ns.normalised DESC, sf.wrong ASC, cm.dob ASC, cm.application_no ASC
                ) AS post_rank
           FROM normalised_scores ns
           JOIN score_facts sf ON sf.candidate_id = ns.candidate_id AND sf.key_id = ANY($3::uuid[])
           JOIN candidate_meta cm ON cm.candidate_id = ns.candidate_id
          WHERE ns.normalisation_id = $2
       )
       INSERT INTO result_entries
         (revision_id, candidate_id, rank, post_rank, normalised, raw_score, wrong, dob,
          application_no, post_id, department_id, selected)
       SELECT $1, candidate_id, rank, post_rank, normalised, raw_score, wrong, dob,
              application_no, post_id, department_id,
              post_rank <= COALESCE((SELECT vacancy_count FROM posts p WHERE p.id = ranked.post_id), 0)
         FROM ranked`,
      [revisionId, normalisation.rows[0].id, keyIds]
    );
    const hash = await client.query<{ hash: string }>(
      `SELECT md5(string_agg(candidate_id::text || ':' || COALESCE(rank,0)::text || ':' ||
              COALESCE(normalised,0)::text, ',' ORDER BY rank NULLS LAST)) AS hash
         FROM result_entries WHERE revision_id = $1`,
      [revisionId]
    );
    await client.query(`UPDATE result_revisions SET merit_hash = $2 WHERE id = $1`, [
      revisionId,
      hash.rows[0].hash ?? '',
    ]);
    await appendOutbox(client, 'scoring', {
      type: 'result.revision.prepared',
      aggregateType: 'result_revision',
      aggregateId: revisionId,
      payload: {
        revisionId,
        examId,
        revisionNo,
        visibleAt: visibleAt ?? new Date().toISOString(),
        meritHash: hash.rows[0].hash ?? '',
        totalCandidates: 0,
      },
    });
  });
  logger.info({ examId, revisionId, revisionNo }, 'result revision prepared');
  return { id: revisionId, revisionNo };
}

async function publishRevision(revisionId: string, announcedAt?: string): Promise<void> {
  const revision = await pool.query(
    `SELECT * FROM result_revisions WHERE id = $1`,
    [revisionId]
  );
  const row = revision.rows[0];
  if (!row) throw notFound('Revision not found');
  if (row.status === 'published') return;
  const stats = await pool.query(
    `SELECT * FROM exam_sheet_stats WHERE exam_id = $1`,
    [row.exam_id]
  );
  const stat = stats.rows[0];
  if (!stat || stat.expected === 0) throw conflict('Publication gate: no expected sheets');
  if (stat.received < stat.expected) {
    throw conflict('Publication gate: not every expected sheet was received', {
      expected: stat.expected,
      received: stat.received,
    });
  }
  if (stat.review_pending > 0) {
    throw conflict('Publication gate: review queue is not empty', {
      reviewPending: stat.review_pending,
    });
  }
  const dispositions = await pool.query<{
    scored: number;
    absent: number;
    voided: number;
    unresolved: number;
  }>(
    `SELECT count(*) FILTER (WHERE status = 'scored')::int AS scored,
            count(*) FILTER (WHERE status = 'absent')::int AS absent,
            count(*) FILTER (WHERE status = 'void')::int AS voided,
            count(*) FILTER (WHERE status IN ('needs_review','corrupt'))::int AS unresolved
       FROM sheet_dispositions WHERE exam_id = $1`,
    [row.exam_id]
  );
  const d = dispositions.rows[0];
  if (d.unresolved > 0 || d.scored + d.absent + d.voided < stat.expected) {
    throw conflict('Publication gate: not every sheet is disposed', {
      expected: stat.expected,
      ...d,
    });
  }
  const previous = await pool.query<{ id: string; revision_no: number }>(
    `SELECT id, revision_no FROM result_revisions
      WHERE exam_id = $1 AND status = 'published' AND revision_no < $2
      ORDER BY revision_no DESC LIMIT 1`,
    [row.exam_id, row.revision_no]
  );
  let changedCandidates = 0;
  if (previous.rows[0]) {
    const changed = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM result_entries e
         LEFT JOIN result_entries p ON p.revision_id = $2 AND p.candidate_id = e.candidate_id
        WHERE e.revision_id = $1
          AND (p.rank IS DISTINCT FROM e.rank OR p.selected IS DISTINCT FROM e.selected)`,
      [revisionId, previous.rows[0].id]
    );
    changedCandidates = changed.rows[0].count;
  }
  const selection = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM result_entries WHERE revision_id = $1 AND selected`,
    [revisionId]
  );
  const departments = await pool.query<{ department_id: string }>(
    `SELECT DISTINCT department_id FROM result_entries
      WHERE revision_id = $1 AND selected AND department_id IS NOT NULL`,
    [revisionId]
  );
  const visibleAt = announcedAt ?? new Date().toISOString();
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE result_revisions SET status = 'published', visible_at = $2, published_at = now()
        WHERE id = $1`,
      [revisionId, visibleAt]
    );
    await appendOutbox(client, 'scoring', {
      type: 'result.revision.published',
      version: 2,
      aggregateType: 'result_revision',
      aggregateId: revisionId,
      payload: {
        revisionId,
        examId: row.exam_id,
        revisionNo: row.revision_no,
        visibleAt,
        meritHash: row.merit_hash,
        totalCandidates: selection.rows[0].count,
        reason: row.reason,
        changedCandidates,
        selectionCount: selection.rows[0].count,
      },
    });
    if (previous.rows[0]) {
      await appendOutbox(client, 'scoring', {
        type: 'result.selection.changed',
        aggregateType: 'result_revision',
        aggregateId: revisionId,
        payload: {
          revisionId,
          examId: row.exam_id,
          revisionNo: row.revision_no,
          departmentIds: departments.rows.map((r) => r.department_id),
          changedCandidates,
        },
      });
    }
  });
  logger.info({ revisionId, changedCandidates }, 'result revision published');
}

async function explain(revisionId: string, candidateId: string): Promise<unknown> {
  const revision = await pool.query(
    `SELECT r.*, n.key_release_id FROM result_revisions r
       JOIN normalisation_versions n ON n.id = r.normalisation_id WHERE r.id = $1`,
    [revisionId]
  );
  const row = revision.rows[0];
  if (!row) throw notFound('Revision not found');
  const previous = await pool.query(
    `SELECT r.*, n.key_release_id FROM result_revisions r
       JOIN normalisation_versions n ON n.id = r.normalisation_id
      WHERE r.exam_id = $1 AND r.revision_no < $2 ORDER BY r.revision_no DESC LIMIT 1`,
    [row.exam_id, row.revision_no]
  );
  const currentFact = await pool.query(
    `SELECT sf.* FROM score_facts sf
       JOIN key_release_items kri ON kri.release_id = $1 AND kri.key_id = sf.key_id
      WHERE sf.candidate_id = $2 LIMIT 1`,
    [row.key_release_id, candidateId]
  );
  const previousFact = previous.rows[0]
    ? await pool.query(
        `SELECT sf.* FROM score_facts sf
           JOIN key_release_items kri ON kri.release_id = $1 AND kri.key_id = sf.key_id
          WHERE sf.candidate_id = $2 LIMIT 1`,
        [previous.rows[0].key_release_id, candidateId]
      )
    : { rows: [] };
  const oldOutcomes = new Map<number, QuestionResult>(
    (previousFact.rows[0]?.outcomes ?? []).map((o: QuestionResult) => [o.q, o])
  );
  const changes: Array<Record<string, unknown>> = [];
  for (const outcome of currentFact.rows[0]?.outcomes ?? []) {
    const old = oldOutcomes.get(outcome.q);
    if (!old || old.outcome !== outcome.outcome || old.marks !== outcome.marks) {
      changes.push({
        questionNo: outcome.q,
        oldOutcome: old?.outcome ?? null,
        newOutcome: outcome.outcome,
        oldMarks: old?.marks ?? null,
        newMarks: outcome.marks,
      });
    }
  }
  return {
    revisionId,
    revisionNo: row.revision_no,
    candidateId,
    oldRaw: previousFact.rows[0]?.raw_score ?? null,
    newRaw: currentFact.rows[0]?.raw_score ?? null,
    reason: row.reason,
    changes,
  };
}

const router = Router();

router.post(
  '/api/v1/admin/keys',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const { examId, shiftId, versionNo, items, status = 'draft', reason } = req.body ?? {};
    if (!examId || !shiftId || !Array.isArray(items) || items.length === 0) {
      throw badRequest('examId, shiftId and items are required');
    }
    const id = randomUUID();
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO answer_keys (id, exam_id, shift_id, version_no, status, reason)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, examId, shiftId, Number(versionNo ?? 1), status, reason ?? null]
      );
      for (const item of items) {
        await client.query(
          `INSERT INTO answer_key_items (key_id, question_no, correct_options, dropped)
           VALUES ($1,$2,$3,$4)`,
          [id, item.questionNo, JSON.stringify(item.correctOptions ?? []), Boolean(item.dropped)]
        );
      }
    });
    res.status(201).json({ keyId: id });
  })
);

router.get(
  '/api/v1/admin/keys',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const examId = String(req.query.examId ?? '');
    const result = await pool.query(
      `SELECT k.*, count(i.question_no)::int AS questions
         FROM answer_keys k LEFT JOIN answer_key_items i ON i.key_id = k.id
        WHERE ($1 = '' OR k.exam_id = $1)
        GROUP BY k.id ORDER BY k.created_at DESC LIMIT 100`,
      [examId]
    );
    res.json({ keys: result.rows });
  })
);

router.post(
  '/api/v1/admin/key-releases',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const { examId, reason, keys } = req.body ?? {};
    if (!examId || !Array.isArray(keys) || keys.length === 0) {
      throw badRequest('examId and keys are required');
    }
    const version = await pool.query<{ n: number }>(
      `SELECT COALESCE(MAX(version_no), 0)::int AS n FROM key_releases WHERE exam_id = $1`,
      [examId]
    );
    const id = randomUUID();
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO key_releases (id, exam_id, version_no, status, reason)
         VALUES ($1,$2,$3,'draft',$4)`,
        [id, examId, version.rows[0].n + 1, reason ?? 'key release']
      );
      for (const key of keys) {
        await client.query(
          `INSERT INTO key_release_items (release_id, shift_id, key_id) VALUES ($1,$2,$3)`,
          [id, key.shiftId, key.keyId]
        );
      }
    });
    res.status(201).json({ releaseId: id, versionNo: version.rows[0].n + 1 });
  })
);

router.get(
  '/api/v1/admin/key-releases',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM key_releases WHERE exam_id = $1 ORDER BY version_no DESC LIMIT 20`,
      [String(req.query.examId ?? '')]
    );
    res.json({ releases: result.rows });
  })
);

router.get(
  '/api/v1/admin/key-releases/:id',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const release = await pool.query(`SELECT * FROM key_releases WHERE id = $1`, [
      String(req.params.id),
    ]);
    if (!release.rows[0]) throw notFound('Release not found');
    const items = await pool.query(
      `SELECT kri.shift_id, kri.key_id, aki.question_no, aki.correct_options, aki.dropped
         FROM key_release_items kri JOIN answer_key_items aki ON aki.key_id = kri.key_id
        WHERE kri.release_id = $1 ORDER BY kri.shift_id, aki.question_no`,
      [String(req.params.id)]
    );
    res.json({ release: release.rows[0], items: items.rows });
  })
);

router.post(
  '/api/v1/admin/key-releases/:id/activate',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const releaseId = String(req.params.id);
    const release = await pool.query<ReleaseRow>(`SELECT * FROM key_releases WHERE id = $1`, [
      releaseId,
    ]);
    if (!release.rows[0]) throw notFound('Release not found');
    if (release.rows[0].status === 'active') return res.json({ ok: true, alreadyActive: true });
    const keys = await releaseKeys(releaseId);
    if (keys.size === 0) throw conflict('Release has no keys');
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE key_releases SET status = 'superseded' WHERE exam_id = $1 AND status = 'active'`,
        [release.rows[0].exam_id]
      );
      await client.query(
        `UPDATE key_releases SET status = 'active', activated_at = now() WHERE id = $1`,
        [releaseId]
      );
      await client.query(
        `UPDATE answer_keys SET status = 'final', activated_at = now()
          WHERE id IN (SELECT key_id FROM key_release_items WHERE release_id = $1)`,
        [releaseId]
      );
      await appendOutbox(client, 'scoring', {
        type: 'scoring.key_release.activated',
        aggregateType: 'key_release',
        aggregateId: releaseId,
        payload: {
          releaseId,
          examId: release.rows[0].exam_id,
          versionNo: release.rows[0].version_no,
          reason: release.rows[0].reason ?? 'activated',
          keys: [...keys.entries()].map(([shiftId, value]) => ({
            shiftId,
            keyId: value.keyId,
            items: value.items,
          })),
        },
      });
    });
    let cursor = '00000000-0000-0000-0000-000000000000';
    const sheetIds: string[] = [];
    for (;;) {
      const page = await fetchJson<{
        sheets: Array<{ id: string }>;
        nextCursor: string | null;
      }>(
        `${serviceUrl('scanning')}/internal/sheets?examId=${encodeURIComponent(
          release.rows[0].exam_id
        )}&cursor=${cursor}&limit=1000`
      );
      sheetIds.push(...page.sheets.map((s) => s.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    const runId = await createRun(
      release.rows[0].exam_id,
      releaseId,
      sheetIds,
      `key revision v${release.rows[0].version_no}`
    );
    res.json({ ok: true, runId, sheets: sheetIds.length });
  })
);

router.post(
  '/api/v1/admin/scoring-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { examId, reason = 'manual scoring' } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const release = await activeRelease(examId);
    if (!release) throw conflict('No active key release');
    const sheetIds: string[] = [];
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await fetchJson<{ sheets: Array<{ id: string }>; nextCursor: string | null }>(
        `${serviceUrl('scanning')}/internal/sheets?examId=${encodeURIComponent(
          examId
        )}&cursor=${cursor}&limit=1000`
      );
      sheetIds.push(...page.sheets.map((s) => s.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    const runId = await createRun(examId, release.id, sheetIds, reason);
    res.status(202).json({ runId, sheets: sheetIds.length });
  })
);

router.get(
  '/api/v1/admin/scoring-runs/:id',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(`SELECT * FROM scoring_runs WHERE id = $1`, [
      String(req.params.id),
    ]);
    if (!result.rows[0]) throw notFound('Scoring run not found');
    res.json({ run: result.rows[0] });
  })
);

router.get(
  '/api/v1/admin/scoring-runs',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM scoring_runs WHERE exam_id = $1 ORDER BY started_at DESC LIMIT 20`,
      [String(req.query.examId ?? '')]
    );
    res.json({ runs: result.rows });
  })
);

router.get(
  '/api/v1/me/active-keys',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const release = await activeRelease(String(req.query.examId ?? ''));
    if (!release) return res.json({ release: null, keys: [] });
    const keys = await releaseKeys(release.id);
    res.json({
      release: { id: release.id, versionNo: release.version_no },
      keys: [...keys.entries()].map(([shiftId, value]) => ({
        shiftId,
        keyId: value.keyId,
      })),
    });
  })
);

router.post(
  '/api/v1/admin/normalisations',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { examId, reason = 'manual normalisation' } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const id = await computeNormalisation(examId, reason);
    res.status(201).json({ normalisationId: id });
  })
);

router.get(
  '/api/v1/admin/normalisations',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM normalisation_versions WHERE exam_id = $1 ORDER BY version_no DESC LIMIT 20`,
      [String(req.query.examId ?? '')]
    );
    res.json({ normalisations: result.rows });
  })
);

router.post(
  '/api/v1/admin/result-revisions',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { examId, reason = 'result revision', visibleAt } = req.body ?? {};
    if (!examId) throw badRequest('examId is required');
    const revision = await buildRevision(examId, reason, visibleAt);
    res.status(201).json(revision);
  })
);

router.get(
  '/api/v1/admin/result-revisions',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM result_revisions WHERE exam_id = $1 ORDER BY revision_no DESC LIMIT 20`,
      [String(req.query.examId ?? '')]
    );
    res.json({ revisions: result.rows });
  })
);

router.get(
  '/api/v1/admin/result-revisions/:id',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(`SELECT * FROM result_revisions WHERE id = $1`, [
      String(req.params.id),
    ]);
    if (!result.rows[0]) throw notFound('Revision not found');
    res.json({ revision: result.rows[0] });
  })
);

router.post(
  '/api/v1/admin/result-revisions/:id/publish',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    await publishRevision(String(req.params.id), req.body?.announcedAt);
    res.json({ ok: true });
  })
);

router.post(
  '/api/v1/admin/workers/crash',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    res.status(202).json({ ok: true, worker: 'scoring' });
    setTimeout(() => process.exit(1), 150);
  })
);

router.get(
  '/internal/result-revisions/:id/entries',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 5000), 10_000);
    const cursor = Number(req.query.cursor ?? -1);
    const result = await pool.query(
      `SELECT e.candidate_id AS "candidateId", e.rank, e.post_rank AS "postRank", e.normalised,
              e.raw_score AS "rawScore", e.wrong, e.post_id AS "postId", e.department_id AS "departmentId",
              e.selected, e.dob, e.application_no AS "applicationNo", cm.name
         FROM result_entries e LEFT JOIN candidate_meta cm ON cm.candidate_id = e.candidate_id
        WHERE e.revision_id = $1 AND e.rank > $2
        ORDER BY e.rank LIMIT $3`,
      [String(req.params.id), cursor, limit]
    );
    res.json({
      entries: result.rows,
      nextCursor:
        result.rows.length === limit ? result.rows[result.rows.length - 1].rank : null,
    });
  })
);

router.get(
  '/internal/result-revisions/:id/explanations/:candidateId',
  asyncHandler(async (req, res) => {
    res.json({
      explanation: await explain(String(req.params.id), String(req.params.candidateId)),
    });
  })
);

router.post(
  '/api/v1/me/objections',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const { examId, shiftId, questionNo, keyId, reason } = req.body ?? {};
    if (!examId || !shiftId || !questionNo || !keyId || !reason) {
      throw badRequest('examId, shiftId, questionNo, keyId and reason are required');
    }
    const key = await pool.query(
      `SELECT * FROM answer_keys WHERE id = $1 AND status = 'final'`,
      [keyId]
    );
    if (!key.rows[0]) throw conflict('The final key is not active for this question');
    const application = await fetchJson<{ application: { id: string } }>(
      `${serviceUrl('application')}/internal/applications/by-candidate/${req.auth!.sub}`
    );
    const id = randomUUID();
    await pool.query(
      `INSERT INTO objections
         (id, candidate_id, application_id, exam_id, shift_id, question_no, key_id, reason, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending_payment')
       ON CONFLICT (candidate_id, key_id, question_no) DO NOTHING`,
      [id, req.auth!.sub, application.application.id, examId, shiftId, questionNo, keyId, reason]
    );
    const row = await pool.query(
      `SELECT * FROM objections WHERE candidate_id = $1 AND key_id = $2 AND question_no = $3`,
      [req.auth!.sub, keyId, questionNo]
    );
    res.status(201).json({ objection: row.rows[0] });
  })
);

router.post(
  '/api/v1/me/objections/:id/pay',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const objection = await pool.query(
      `SELECT * FROM objections WHERE id = $1 AND candidate_id = $2`,
      [String(req.params.id), req.auth!.sub]
    );
    if (!objection.rows[0]) throw notFound('Objection not found');
    if (objection.rows[0].status !== 'pending_payment') {
      throw conflict('Objection is not awaiting payment');
    }
    const response = await fetch(`${serviceUrl('payment')}/internal/intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': config.internalToken },
      body: JSON.stringify({
        applicationId: objection.rows[0].application_id,
        candidateId: req.auth!.sub,
        purpose: 'objection',
        subjectId: objection.rows[0].id,
        amountPaise: 10_000,
      }),
    });
    if (!response.ok) throw conflict('Could not create objection payment');
    const body = (await response.json()) as { intent: { id: string } };
    await pool.query(`UPDATE objections SET payment_id = $2 WHERE id = $1`, [
      objection.rows[0].id,
      body.intent.id,
    ]);
    res.status(202).json({ intent: body.intent });
  })
);

router.get(
  '/api/v1/me/objections',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM objections WHERE candidate_id = $1 ORDER BY created_at DESC`,
      [req.auth!.sub]
    );
    res.json({ objections: result.rows });
  })
);

router.get(
  '/api/v1/admin/objections',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM objections WHERE exam_id = $1 ORDER BY created_at DESC LIMIT 500`,
      [String(req.query.examId ?? '')]
    );
    res.json({ objections: result.rows });
  })
);

router.post(
  '/api/v1/admin/objections/:id/review',
  authRequired,
  roles('admin', 'expert'),
  asyncHandler(async (req, res) => {
    const { decision, reason } = req.body ?? {};
    if (!['upheld', 'rejected'].includes(decision)) throw badRequest('decision must be upheld or rejected');
    const objection = await pool.query(`SELECT * FROM objections WHERE id = $1`, [
      String(req.params.id),
    ]);
    if (!objection.rows[0]) throw notFound('Objection not found');
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE objections SET status = $2, decision_reason = $3, decided_by = $4, decided_at = now()
          WHERE id = $1`,
        [String(req.params.id), decision, reason ?? null, req.auth!.sub]
      );
      if (decision === 'upheld') {
        await appendOutbox(client, 'scoring', {
          type: 'objection.upheld',
          aggregateType: 'objection',
          aggregateId: String(req.params.id),
          payload: {
            objectionId: String(req.params.id),
            candidateId: objection.rows[0].candidate_id,
            examId: objection.rows[0].exam_id,
            shiftId: objection.rows[0].shift_id,
            questionNo: objection.rows[0].question_no,
            keyId: objection.rows[0].key_id,
            reason: reason ?? 'upheld',
          },
        });
      }
    });
    res.json({ ok: true });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const duplicateFacts = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT sheet_id, key_id FROM score_facts GROUP BY sheet_id, key_id HAVING count(*) > 1
       ) x`
    );
    const missingTrace = await pool.query(
      `SELECT count(*)::int AS count FROM score_facts
        WHERE image_sha256 IS NULL OR key_id IS NULL`
    );
    res.json({
      ok: duplicateFacts.rows[0].count === 0 && missingTrace.rows[0].count === 0,
      checks: [
        { name: 'I4_no_double_score', ok: duplicateFacts.rows[0].count === 0, violations: duplicateFacts.rows[0].count },
        { name: 'I5_traceable_marks', ok: missingTrace.rows[0].count === 0, violations: missingTrace.rows[0].count },
      ],
    });
  })
);

const app = createApp({ name: 'scoring', pool, routes: router });
const server = startHttp(app, servicePort('scoring'), 'scoring');
const relay = startOutboxRelay({ pool, producer: 'scoring', redisUrl: config.redisUrl });

const scoreWorker = createWorker(
  QUEUES.scanScore,
  async (job) => {
    const data = job.data as { runId: string; sheetIds: string[] };
    await scoreSheets(data.runId, data.sheetIds);
  },
  { concurrency: 4 }
);
const rescoreWorker = createWorker(
  QUEUES.scanRescore,
  async (job) => {
    const data = job.data as { runId: string; sheetIds: string[] };
    await scoreSheets(data.runId, data.sheetIds);
  },
  { concurrency: 4 }
);

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:scoring',
  consumer: 'scoring-1',
  handlers: {
    'scan.batch.completed': async (event: EventEnvelope) => {
      const payload = event.payload as {
        examId: string;
        sheetIds: string[];
        count: number;
        needsReview: number;
        corrupt: number;
      };
      await pool.query(
        `INSERT INTO exam_sheet_stats (exam_id, expected, received, review_pending, corrupt)
         VALUES ($1,$2,$2,$3,$4)
         ON CONFLICT (exam_id) DO UPDATE SET
           expected = exam_sheet_stats.expected + EXCLUDED.expected,
           received = exam_sheet_stats.received + EXCLUDED.received,
           review_pending = exam_sheet_stats.review_pending + EXCLUDED.review_pending,
           corrupt = exam_sheet_stats.corrupt + EXCLUDED.corrupt,
           updated_at = now()`,
        [payload.examId, payload.count, payload.needsReview, payload.corrupt]
      );
      const release = await activeRelease(payload.examId);
      if (release) {
        await createRun(payload.examId, release.id, payload.sheetIds, `scan batch ${event.aggregateId}`);
      }
    },
    'sheet.resolved': async (event: EventEnvelope) => {
      const payload = event.payload as { sheetId: string };
      const sheet = await fetchJson<{
        sheets: Array<{ id: string; candidateId: string; examId: string }>;
      }>(`${serviceUrl('scanning')}/internal/sheets/by-ids?ids=${payload.sheetId}`);
      const examId = sheet.sheets[0]?.examId;
      if (!examId) return;
      await pool.query(
        `UPDATE exam_sheet_stats SET review_pending = GREATEST(0, review_pending - 1), updated_at = now()
          WHERE exam_id = $1`,
        [examId]
      );
      const active = await activeRelease(examId);
      if (active) {
        await createRun(examId, active.id, [payload.sheetId], 'review resolved');
      }
    },
    'attendance.recorded': async (event: EventEnvelope, client) => {
      const payload = event.payload as {
        records: Array<{
          candidateId: string;
          status: string;
          effectiveAt: string;
          sourceSeq: number;
        }>;
      };
      for (const record of payload.records) {
        await client.query(
          `INSERT INTO attendance_current (candidate_id, status, effective_at, source_seq, updated_at)
           VALUES ($1,$2,$3,$4,now())
           ON CONFLICT (candidate_id) DO UPDATE
             SET status = EXCLUDED.status, effective_at = EXCLUDED.effective_at,
                 source_seq = EXCLUDED.source_seq, updated_at = now()
           WHERE EXCLUDED.effective_at > attendance_current.effective_at
              OR (EXCLUDED.effective_at = attendance_current.effective_at
                  AND EXCLUDED.source_seq > attendance_current.source_seq)`,
          [record.candidateId, record.status, record.effectiveAt, record.sourceSeq]
        );
        if (record.status === 'absent') {
          await client.query(
            `UPDATE sheet_dispositions SET status = 'absent', updated_at = now()
              WHERE candidate_id = $1 AND status IN ('scored','pending')`,
            [record.candidateId]
          );
        } else {
          await client.query(
            `UPDATE sheet_dispositions SET status = 'pending', updated_at = now()
              WHERE candidate_id = $1 AND status = 'absent'`,
            [record.candidateId]
          );
        }
      }
    },
    'payment.succeeded': async (event: EventEnvelope) => {
      const payload = event.payload as { purpose: string; subjectId?: string; paymentId: string };
      if (payload.purpose !== 'objection' || !payload.subjectId) return;
      await pool.query(
        `UPDATE objections SET status = 'paid', payment_id = COALESCE(payment_id, $2)
          WHERE id = $1 AND status = 'pending_payment'`,
        [payload.subjectId, payload.paymentId]
      );
    },
  },
});
await consumer.start();

async function shutdown(): Promise<void> {
  logger.info('scoring shutting down');
  await Promise.all([scoreWorker.close(), rescoreWorker.close()]);
  await consumer.stop();
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
