import 'dotenv/config';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import {
  config,
  createDb,
  databaseUrlFor,
  logger,
  optional,
  waitForDb,
} from '@pariksha/platform';

const APPLICANTS = Number(process.env.SEED_APPLICANTS ?? config.seed.applicants);
const CENTRES = Number(process.env.SEED_CENTRES ?? config.seed.centres);
const DISTRICTS = Number(process.env.SEED_DISTRICTS ?? config.seed.districts);
const DEPARTMENTS = Number(process.env.SEED_DEPARTMENTS ?? config.seed.departments);
const POSTS = Number(process.env.SEED_POSTS ?? config.seed.posts);
const EXAM_ID = process.env.SEED_EXAM_ID ?? config.seed.examId;
const DEPARTMENT_URL = optional('DEPARTMENT_ENDPOINT_URL', 'http://localhost:4105');
const DEPARTMENT_SECRET = optional(
  'DEPARTMENT_WEBHOOK_SECRET',
  'pariksha-demo-department-secret-change-me'
);

const identity = createDb(databaseUrlFor('identity'));
const application = createDb(databaseUrlFor('application'));
const allocation = createDb(databaseUrlFor('allocation'));
const scanning = createDb(databaseUrlFor('scanning'));
const scoring = createDb(databaseUrlFor('scoring'));
const notification = createDb(databaseUrlFor('notification'));

await Promise.all([
  waitForDb(identity.pool),
  waitForDb(application.pool),
  waitForDb(allocation.pool),
  waitForDb(scanning.pool),
  waitForDb(scoring.pool),
  waitForDb(notification.pool),
]);

const candidateHash = bcrypt.hashSync('candidate123', 8);
const staff = [
  ['11111111-1111-1111-1111-111111111111', 'admin', 'Board Admin', 'admin@pariksha.local', 'admin123', null],
  ['11111111-1111-1111-1111-111111111112', 'finance', 'Finance Officer', 'finance@pariksha.local', 'finance123', null],
  ['11111111-1111-1111-1111-111111111113', 'scanning', 'Scanning Agency', 'scanning@pariksha.local', 'scanning123', null],
  ['11111111-1111-1111-1111-111111111114', 'expert', 'Subject Expert', 'expert@pariksha.local', 'expert123', null],
  ['11111111-1111-1111-1111-111111111115', 'department', 'Department One', 'dept-01@pariksha.local', 'dept123', 'dept-01'],
] as const;

for (const [id, role, name, email, password, departmentId] of staff) {
  await identity.pool.query(
    `INSERT INTO users (id, role, name, email, password_hash, department_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO NOTHING`,
    [id, role, name, email, bcrypt.hashSync(password, 8), departmentId]
  );
}

await identity.pool.query(
  `INSERT INTO users (id, role, name, phone, password_hash, application_no)
   SELECT ('00000000-0000-0000-0002-' || lpad(seq::text, 12, '0'))::uuid,
          'candidate',
          'Candidate ' || lpad(seq::text, 5, '0'),
          '9' || lpad((100000000 + seq)::text, 9, '0'),
          $1,
          'APP-DEMO-' || lpad(seq::text, 7, '0')
     FROM generate_series(1, $2) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [candidateHash, APPLICANTS]
);
logger.info({ applicants: APPLICANTS }, 'identity candidates seeded');

await allocation.pool.query(
  `INSERT INTO exams (id, name, exam_date) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
  [EXAM_ID, 'Saptagiri State Recruitment Examination 2026', '2026-12-20']
);
await allocation.pool.query(
  `INSERT INTO districts (id, name)
   SELECT 'district-' || lpad(seq::text, 2, '0'), 'District ' || lpad(seq::text, 2, '0')
     FROM generate_series(1, $1) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [DISTRICTS]
);
await allocation.pool.query(
  `INSERT INTO centres (id, district_id, code, name, exam_id)
   SELECT 'centre-' || lpad(seq::text, 4, '0'),
          'district-' || lpad((((seq - 1) % $1) + 1)::text, 2, '0'),
          'C' || lpad(seq::text, 4, '0'),
          'Centre ' || lpad(seq::text, 4, '0'),
          $3
     FROM generate_series(1, $2) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [DISTRICTS, CENTRES, EXAM_ID]
);
await allocation.pool.query(
  `WITH base AS (
     SELECT c.id AS centre_id, s AS shift_id,
            600 + ((substring(c.id from 8)::int * 37 + s * 17) % 601) AS total
       FROM centres c CROSS JOIN generate_series(1, 3) AS s
   )
   INSERT INTO centre_shift_capacity
     (centre_id, shift_id, total_seats, ground_floor_seats, scribe_seats, exam_id)
   SELECT centre_id, shift_id, total,
          GREATEST(4, round(total * 0.08)::int),
          GREATEST(1, round(total * 0.02)::int),
          $1
     FROM base
   ON CONFLICT (centre_id, shift_id) DO NOTHING`,
  [EXAM_ID]
);
logger.info({ centres: CENTRES }, 'allocation centres seeded');

await scoring.pool.query(
  `INSERT INTO departments (id, code, name)
   SELECT 'dept-' || lpad(seq::text, 2, '0'), 'D' || lpad(seq::text, 2, '0'), 'Department ' || lpad(seq::text, 2, '0')
     FROM generate_series(1, $1) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [DEPARTMENTS]
);
await scoring.pool.query(
  `INSERT INTO posts (id, department_id, title, vacancy_count)
   SELECT 'post-' || lpad(seq::text, 4, '0'),
          'dept-' || lpad((((seq - 1) % $1) + 1)::text, 2, '0'),
          'Post ' || lpad(seq::text, 4, '0'),
          1
     FROM generate_series(1, $2) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [DEPARTMENTS, POSTS]
);
logger.info({ posts: POSTS }, 'scoring departments and posts seeded');

const existingRelease = await scoring.pool.query(
  `SELECT id FROM key_releases WHERE exam_id = $1 AND version_no = 1`,
  [EXAM_ID]
);
if (!existingRelease.rows[0]) {
  const releaseId = crypto.randomUUID();
  await scoring.pool.query(
    `INSERT INTO key_releases (id, exam_id, version_no, status, reason)
     VALUES ($1,$2,1,'draft','demo key release')`,
    [releaseId, EXAM_ID]
  );
  for (const shiftId of [1, 2, 3]) {
    const keyId = crypto.randomUUID();
    await scoring.pool.query(
      `INSERT INTO answer_keys (id, exam_id, shift_id, version_no, status, reason)
       VALUES ($1,$2,$3,1,'draft','demo key')`,
      [keyId, EXAM_ID, shiftId]
    );
    await scoring.pool.query(
      `INSERT INTO answer_key_items (key_id, question_no, correct_options, dropped)
       SELECT $1, q, '["A"]'::jsonb, false FROM generate_series(1,150) AS q`,
      [keyId]
    );
    await scoring.pool.query(
      `INSERT INTO key_release_items (release_id, shift_id, key_id) VALUES ($1,$2,$3)`,
      [releaseId, shiftId, keyId]
    );
  }
  logger.info({ releaseId }, 'demo answer key release seeded');
}

await scanning.pool.query(
  `INSERT INTO hubs (id, name)
   SELECT 'hub-' || lpad(seq::text, 2, '0'), 'District Hub ' || lpad(seq::text, 2, '0')
     FROM generate_series(1, $1) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [DISTRICTS]
);

await notification.pool.query(
  `INSERT INTO departments (id, code, name, endpoint_url, secret)
   SELECT 'dept-' || lpad(seq::text, 2, '0'), 'D' || lpad(seq::text, 2, '0'),
          'Department ' || lpad(seq::text, 2, '0'), $1, $2
     FROM generate_series(1, $3) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [`${DEPARTMENT_URL}/notify`, DEPARTMENT_SECRET, DEPARTMENTS]
);
logger.info('notification departments seeded');

await application.pool.query(
  `INSERT INTO applications
     (id, candidate_id, exam_id, application_no, post_id, department_id, name, dob, phone,
      status, fee_status, accessibility, scribe, submitted_at_us, confirmation_seq)
   SELECT ('00000000-0000-0000-0003-' || lpad(seq::text, 12, '0'))::uuid,
          ('00000000-0000-0000-0002-' || lpad(seq::text, 12, '0'))::uuid,
          $1,
          'APP-DEMO-' || lpad(seq::text, 7, '0'),
          'post-' || lpad((((seq - 1) % $2) + 1)::text, 4, '0'),
          'dept-' || lpad((((seq - 1) % $3) + 1)::text, 2, '0'),
          'Candidate ' || lpad(seq::text, 5, '0'),
          DATE '1990-01-01' + ((seq * 37) % 8000),
          '9' || lpad((100000000 + seq)::text, 9, '0'),
          'confirmed', 'paid',
          CASE WHEN seq % 50 = 0 THEN 'scribe'
               WHEN seq % 20 = 0 THEN 'ground_floor'
               ELSE 'none' END,
          (seq % 50 = 0),
          $4::bigint + seq::bigint * 1000,
          seq
     FROM generate_series(1, $5) AS seq
   ON CONFLICT (id) DO NOTHING`,
  [EXAM_ID, POSTS, DEPARTMENTS, Date.now() * 1000, APPLICANTS]
);
await application.pool.query(
  `INSERT INTO application_preferences (application_id, rank, district_id)
   SELECT a.id, r,
          'district-' || lpad((((a.confirmation_seq + r * 10) % $1) + 1)::text, 2, '0')
     FROM applications a
     CROSS JOIN generate_series(1, 3) AS r
   ON CONFLICT (application_id, rank) DO NOTHING`,
  [DISTRICTS]
);
await application.pool.query(
  `SELECT setval('application_no_seq', GREATEST((SELECT COALESCE(MAX(confirmation_seq), 0) FROM applications), 1), true)`
);
await application.pool.query(
  `SELECT setval('application_confirmation_seq', GREATEST((SELECT COALESCE(MAX(confirmation_seq), 0) FROM applications), 1), true)`
);
logger.info({ applications: APPLICANTS }, 'applications seeded');

await Promise.all([
  identity.pool.end(),
  application.pool.end(),
  allocation.pool.end(),
  scanning.pool.end(),
  scoring.pool.end(),
  notification.pool.end(),
]);
logger.info('seed complete');
