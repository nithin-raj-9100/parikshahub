import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  config,
  createDb,
  databaseUrlFor,
  logger,
  waitForDb,
} from '@pariksha/platform';

export interface WorldOptions {
  examId: string;
  applicants: number;
  districts?: number;
  centres?: number;
  posts?: number;
  departments?: number;
  centreCapacity?: number;
  oneCentrePerDistrict?: boolean;
  accessibilityEvery?: number;
}

export interface World {
  examId: string;
  releaseId: string;
  keyIds: Record<number, string>;
  districtIds: string[];
  centreIds: string[];
  applicantCount: number;
  dbs: ReturnType<typeof dbHandles>;
  candidateId: (seq: number) => string;
  applicationId: (seq: number) => string;
  applicationNo: (seq: number) => string;
  close: () => Promise<void>;
}

export function uuidFor(examId: string, kind: string, seq: number): string {
  const hex = createHash('md5').update(`${examId}:${kind}:${seq}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function applicationNoFor(examId: string, seq: number): string {
  const compact = examId.replace(/[^a-zA-Z0-9]/g, '').slice(-10).toUpperCase();
  return `APP-${compact}-${String(seq).padStart(7, '0')}`;
}

export async function seedWorld(options: WorldOptions): Promise<World> {
  const examId = options.examId;
  const applicants = options.applicants;
  const districts = options.districts ?? 6;
  const centres = options.centres ?? districts;
  const posts = options.posts ?? Math.max(1, Math.min(applicants, 50));
  const departments = options.departments ?? Math.min(40, posts);
  const capacity = options.centreCapacity ?? 1200;
  const oneCentre = options.oneCentrePerDistrict ?? false;

  const identity = createDb(databaseUrlFor('identity'));
  const application = createDb(databaseUrlFor('application'));
  const allocation = createDb(databaseUrlFor('allocation'));
  const scanning = createDb(databaseUrlFor('scanning'));
  const scoring = createDb(databaseUrlFor('scoring'));
  const notification = createDb(databaseUrlFor('notification'));
  const readmodel = createDb(databaseUrlFor('readmodel'));
  const payment = createDb(databaseUrlFor('payment'));
  const admitcard = createDb(databaseUrlFor('admitcard'));
  await Promise.all([
    waitForDb(identity.pool),
    waitForDb(application.pool),
    waitForDb(allocation.pool),
    waitForDb(scanning.pool),
    waitForDb(scoring.pool),
    waitForDb(notification.pool),
    waitForDb(readmodel.pool),
    waitForDb(payment.pool),
    waitForDb(admitcard.pool),
  ]);

  const districtIds = Array.from(
    { length: districts },
    (_, i) => `${examId}-d${String(i + 1).padStart(2, '0')}`
  );
  const centreIds = Array.from(
    { length: centres },
    (_, i) => `${examId}-c${String(i + 1).padStart(4, '0')}`
  );
  const existing = await application.pool.query<{ id: string; candidate_id: string }>(
    `SELECT id, candidate_id FROM applications WHERE exam_id = $1`,
    [examId]
  );
  const appIds = existing.rows.map((row) => row.id);
  const candidateIds = existing.rows.map((row) => row.candidate_id);

  await application.pool.query(
    `DELETE FROM application_preferences WHERE application_id IN
       (SELECT id FROM applications WHERE exam_id = $1)`,
    [examId]
  );
  if (appIds.length > 0) {
    await payment.pool.query(
      `DELETE FROM refunds WHERE payment_id IN (
         SELECT id FROM payments WHERE application_id = ANY($1::uuid[]))`,
      [appIds]
    );
    await payment.pool.query(`DELETE FROM payments WHERE application_id = ANY($1::uuid[])`, [appIds]);
    await payment.pool.query(
      `DELETE FROM payment_events WHERE intent_id IN (
         SELECT id FROM payment_intents WHERE application_id = ANY($1::uuid[]))`,
      [appIds]
    );
    await payment.pool.query(
      `DELETE FROM payment_intents WHERE application_id = ANY($1::uuid[])`,
      [appIds]
    );
  }
  await admitcard.pool.query(
    `DELETE FROM card_run_items WHERE run_id IN (SELECT id FROM card_runs WHERE exam_id = $1)`,
    [examId]
  );
  await admitcard.pool.query(`DELETE FROM admit_cards WHERE exam_id = $1`, [examId]);
  await admitcard.pool.query(`DELETE FROM card_runs WHERE exam_id = $1`, [examId]);
  await application.pool.query(`DELETE FROM applications WHERE exam_id = $1`, [examId]);
  await allocation.pool.query(`DELETE FROM seat_allocations WHERE exam_id = $1`, [examId]);
  await allocation.pool.query(`DELETE FROM allocation_runs WHERE exam_id = $1`, [examId]);
  await allocation.pool.query(`DELETE FROM centre_cancellations WHERE exam_id = $1`, [examId]);
  await allocation.pool.query(`DELETE FROM centre_shift_capacity WHERE centre_id LIKE $1`, [
    `${examId}-%`,
  ]);
  await allocation.pool.query(`DELETE FROM centres WHERE id LIKE $1`, [`${examId}-%`]);
  await allocation.pool.query(`DELETE FROM districts WHERE id LIKE $1`, [`${examId}-%`]);
  await allocation.pool.query(`DELETE FROM exams WHERE id = $1`, [examId]);
  await scanning.pool.query(
    `DELETE FROM review_queue WHERE sheet_id IN (
       SELECT s.id FROM sheets s JOIN scan_batches b ON b.id = s.batch_id WHERE b.exam_id = $1)`,
    [examId]
  );
  await scanning.pool.query(
    `DELETE FROM sheets WHERE batch_id IN (SELECT id FROM scan_batches WHERE exam_id = $1)`,
    [examId]
  );
  await scanning.pool.query(`DELETE FROM scan_batches WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(
    `DELETE FROM scoring_run_items WHERE run_id IN (SELECT id FROM scoring_runs WHERE exam_id = $1)`,
    [examId]
  );
  await scoring.pool.query(
    `DELETE FROM score_facts WHERE key_id IN
       (SELECT key_id FROM key_release_items WHERE release_id IN
          (SELECT id FROM key_releases WHERE exam_id = $1))`,
    [examId]
  );
  await scoring.pool.query(`DELETE FROM result_entries WHERE revision_id IN (SELECT id FROM result_revisions WHERE exam_id = $1)`, [examId]);
  await scoring.pool.query(`DELETE FROM result_revisions WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM normalised_scores WHERE normalisation_id IN (SELECT id FROM normalisation_versions WHERE exam_id = $1)`, [examId]);
  await scoring.pool.query(`DELETE FROM normalisation_versions WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM scoring_runs WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM objections WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM sheet_dispositions WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM exam_sheet_stats WHERE exam_id = $1`, [examId]);
  if (candidateIds.length > 0) {
    await scoring.pool.query(`DELETE FROM candidate_meta WHERE candidate_id = ANY($1::uuid[])`, [
      candidateIds,
    ]);
  }
  await scoring.pool.query(`DELETE FROM key_release_items WHERE release_id IN (SELECT id FROM key_releases WHERE exam_id = $1)`, [examId]);
  await scoring.pool.query(`DELETE FROM key_releases WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM answer_key_items WHERE key_id IN (SELECT id FROM answer_keys WHERE exam_id = $1)`, [examId]);
  await scoring.pool.query(`DELETE FROM answer_keys WHERE exam_id = $1`, [examId]);
  await scoring.pool.query(`DELETE FROM posts WHERE id LIKE $1`, [`${examId}-%`]);
  await scoring.pool.query(`DELETE FROM departments WHERE id LIKE $1`, [`${examId}-%`]);
  if (candidateIds.length > 0) {
    await notification.pool.query(
      `DELETE FROM deliveries WHERE notification_id IN (
         SELECT id FROM notifications WHERE candidate_id = ANY($1::uuid[]))`,
      [candidateIds]
    );
    await notification.pool.query(`DELETE FROM notifications WHERE candidate_id = ANY($1::uuid[])`, [
      candidateIds,
    ]);
  }
  await notification.pool.query(`DELETE FROM department_notifications WHERE department_id LIKE $1`, [
    `${examId}-%`,
  ]);
  await notification.pool.query(`DELETE FROM departments WHERE id LIKE $1`, [`${examId}-%`]);
  await readmodel.pool.query(`DELETE FROM result_lookup WHERE revision_id IN (SELECT revision_id FROM revision_lookup WHERE exam_id = $1)`, [examId]);
  await readmodel.pool.query(`DELETE FROM merit_lookup WHERE revision_id IN (SELECT revision_id FROM revision_lookup WHERE exam_id = $1)`, [examId]);
  await readmodel.pool.query(`DELETE FROM revision_lookup WHERE exam_id = $1`, [examId]);
  await readmodel.pool.query(`DELETE FROM card_lookup WHERE exam_id = $1`, [examId]);
  await identity.pool.query(`DELETE FROM users WHERE application_no LIKE $1`, [
    `APP-${examId.replace(/[^a-zA-Z0-9]/g, '').slice(-10).toUpperCase()}-%`,
  ]);

  await allocation.pool.query(
    `INSERT INTO exams (id, name, exam_date) VALUES ($1,$2,'2026-12-20')`,
    [examId, `Scenario ${examId}`]
  );
  await allocation.pool.query(
    `INSERT INTO districts (id, name)
     SELECT $1 || '-d' || lpad(seq::text,2,'0'), 'District ' || seq
       FROM generate_series(1,$2) seq`,
    [examId, districts]
  );
  await allocation.pool.query(
    `INSERT INTO centres (id, district_id, code, name, exam_id)
     SELECT $1 || '-c' || lpad(seq::text,4,'0'),
            $1 || '-d' || lpad((((seq-1) % $2) + 1)::text,2,'0'),
            'C' || upper(substring(md5($1),1,4)) || lpad(seq::text,4,'0'), 'Centre ' || seq, $1
       FROM generate_series(1,$3) seq`,
    [examId, districts, centres]
  );
  await allocation.pool.query(
    `WITH base AS (
       SELECT c.id AS centre_id, s AS shift_id, $2::int AS total
         FROM centres c CROSS JOIN generate_series(1,3) s
        WHERE c.id LIKE $1
     )
     INSERT INTO centre_shift_capacity
       (centre_id, shift_id, total_seats, ground_floor_seats, scribe_seats, exam_id)
     SELECT centre_id, shift_id, total,
            GREATEST(2, round(total * 0.1)::int), GREATEST(1, round(total * 0.02)::int), $1
       FROM base`,
    [`${examId}-%`, capacity]
  );

  await scoring.pool.query(
    `INSERT INTO departments (id, code, name)
     SELECT $1 || '-dept' || lpad(seq::text,2,'0'), 'D' || upper(substring(md5($1),1,4)) || seq, 'Department ' || seq
       FROM generate_series(1,$2) seq`,
    [examId, departments]
  );
  await scoring.pool.query(
    `INSERT INTO posts (id, department_id, title, vacancy_count)
     SELECT $1 || '-p' || lpad(seq::text,4,'0'),
            $1 || '-dept' || lpad((((seq-1) % $2) + 1)::text,2,'0'),
            'Post ' || seq, 1
       FROM generate_series(1,$3) seq`,
    [examId, departments, posts]
  );
  await notification.pool.query(
    `INSERT INTO departments (id, code, name, endpoint_url, secret)
     SELECT $1 || '-dept' || lpad(seq::text,2,'0'), 'D' || upper(substring(md5($1),1,4)) || seq, 'Department ' || seq,
            $2, $3
       FROM generate_series(1,$4) seq`,
    [examId, `${config.simulator.departmentUrl}/notify`, config.departmentWebhookSecret, departments]
  );
  await scanning.pool.query(`INSERT INTO hubs (id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [
    `${examId}-hub`,
    `Hub ${examId}`,
  ]);

  const passwordHash = bcrypt.hashSync('candidate123', 8);
  await identity.pool.query(
    `INSERT INTO users (id, role, name, phone, password_hash, application_no)
     SELECT md5($1 || ':u:' || seq)::uuid, 'candidate', 'Candidate ' || seq,
            '9' || lpad((200000000 + seq)::text, 9, '0'), $2,
            'APP-' || upper(substring(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g') from greatest(1, length(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g')) - 9))) || '-' || lpad(seq::text,7,'0')
       FROM generate_series(1,$3) seq`,
    [examId, passwordHash, applicants]
  );
  await application.pool.query(
    `INSERT INTO applications
       (id, candidate_id, exam_id, application_no, post_id, department_id, name, dob, phone,
        status, fee_status, accessibility, scribe, submitted_at_us, confirmation_seq)
     SELECT md5($1 || ':a:' || seq)::uuid,
            md5($1 || ':u:' || seq)::uuid,
            $1,
            'APP-' || upper(substring(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g') from greatest(1, length(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g')) - 9))) || '-' || lpad(seq::text,7,'0'),
            $1 || '-p' || lpad((((seq-1) % $2) + 1)::text,4,'0'),
            $1 || '-dept' || lpad((((seq-1) % $3) + 1)::text,2,'0'),
            'Candidate ' || seq,
            DATE '1990-01-01' + ((seq * 37) % 8000),
            '9' || lpad((200000000 + seq)::text, 9, '0'),
            'confirmed', 'paid',
            CASE WHEN $4 > 0 AND seq % $4 = 0 THEN 'ground_floor' ELSE 'none' END,
            false,
            $5::bigint + seq::bigint * 1000,
            seq
       FROM generate_series(1,$6) seq`,
    [examId, posts, departments, options.accessibilityEvery ?? 0, Date.now() * 1000, applicants]
  );
  await application.pool.query(
    `INSERT INTO application_preferences (application_id, rank, district_id)
     SELECT a.id, r,
            CASE WHEN $2::boolean THEN $1 || '-d01'
                 ELSE $1 || '-d' || lpad((((a.confirmation_seq + r * 2) % $3) + 1)::text,2,'0') END
       FROM applications a CROSS JOIN generate_series(1,3) r
      WHERE a.exam_id = $1
     ON CONFLICT (application_id, rank) DO NOTHING`,
    [examId, oneCentre, districts]
  );

  const keyIds: Record<number, string> = {};
  const releaseId = uuidFor(examId, 'release', 1);
  await scoring.pool.query(
    `INSERT INTO key_releases (id, exam_id, version_no, status, reason)
     VALUES ($1,$2,1,'draft','scenario release')`,
    [releaseId, examId]
  );
  for (const shiftId of [1, 2, 3]) {
    const keyId = uuidFor(examId, `key${shiftId}`, 1);
    keyIds[shiftId] = keyId;
    await scoring.pool.query(
      `INSERT INTO answer_keys (id, exam_id, shift_id, version_no, status, reason)
       VALUES ($1,$2,$3,1,'draft','scenario key')`,
      [keyId, examId, shiftId]
    );
    await scoring.pool.query(
      `INSERT INTO answer_key_items (key_id, question_no, correct_options, dropped)
       SELECT $1, q, '["A"]'::jsonb, false FROM generate_series(1,150) q`,
      [keyId]
    );
    await scoring.pool.query(
      `INSERT INTO key_release_items (release_id, shift_id, key_id) VALUES ($1,$2,$3)`,
      [releaseId, shiftId, keyId]
    );
  }

  logger.info({ examId, applicants, releaseId }, 'scenario world seeded');

  const dbs = { identity, application, allocation, scanning, scoring, notification, readmodel, payment, admitcard };
  return {
    examId,
    releaseId,
    keyIds,
    districtIds,
    centreIds,
    applicantCount: applicants,
    dbs,
    candidateId: (seq) => uuidFor(examId, 'u', seq),
    applicationId: (seq) => uuidFor(examId, 'a', seq),
    applicationNo: (seq) => applicationNoFor(examId, seq),
    close: async () => {
      await Promise.all([
        identity.pool.end(),
        application.pool.end(),
        allocation.pool.end(),
        scanning.pool.end(),
        scoring.pool.end(),
        notification.pool.end(),
        readmodel.pool.end(),
        payment.pool.end(),
        admitcard.pool.end(),
      ]);
    },
  };
}

export function dbHandles() {
  return {
    identity: createDb(databaseUrlFor('identity')),
    application: createDb(databaseUrlFor('application')),
    allocation: createDb(databaseUrlFor('allocation')),
    scanning: createDb(databaseUrlFor('scanning')),
    scoring: createDb(databaseUrlFor('scoring')),
    notification: createDb(databaseUrlFor('notification')),
    readmodel: createDb(databaseUrlFor('readmodel')),
    payment: createDb(databaseUrlFor('payment')),
    admitcard: createDb(databaseUrlFor('admitcard')),
  };
}
