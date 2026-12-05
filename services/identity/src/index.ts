import 'dotenv/config';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import {
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
  config,
  createApp,
  createDb,
  databaseUrlFor,
  logger,
  newId,
  notFound,
  roles,
  servicePort,
  signToken,
  startHttp,
  startOutboxRelay,
  unauthorized,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import type { JwtClaims, Role } from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('identity'));
await waitForDb(pool);

interface UserRow {
  id: string;
  role: Role;
  name: string;
  email: string | null;
  phone: string | null;
  password_hash: string;
  application_no: string | null;
  department_id: string | null;
}

const router = Router();

router.post(
  '/api/v1/auth/login',
  asyncHandler(async (req, res) => {
    const { login, password } = req.body ?? {};
    if (!login || !password) throw badRequest('login and password are required');
    const result = await pool.query<UserRow>(
      `SELECT id, role, name, email, phone, password_hash, application_no, department_id
         FROM users
        WHERE lower(email) = lower($1) OR application_no = $1
        LIMIT 1`,
      [String(login)]
    );
    const user = result.rows[0];
    if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
      throw unauthorized('Invalid credentials');
    }
    const claims: JwtClaims = {
      sub: user.id,
      role: user.role,
      name: user.name,
      applicationNo: user.application_no ?? undefined,
      departmentId: user.department_id ?? undefined,
    };
    res.json({
      token: signToken(claims),
      user: {
        id: user.id,
        role: user.role,
        name: user.name,
        email: user.email,
        applicationNo: user.application_no,
        departmentId: user.department_id,
      },
    });
  })
);

router.get(
  '/api/v1/auth/me',
  authRequired,
  asyncHandler(async (req, res) => {
    res.json({ user: req.auth });
  })
);

router.get(
  '/internal/candidates/:id/contact',
  asyncHandler(async (req, res) => {
    const result = await pool.query<UserRow>(
      `SELECT id, role, name, email, phone, application_no, department_id
         FROM users WHERE id = $1`,
      [req.params.id]
    );
    const user = result.rows[0];
    if (!user) throw notFound('Candidate not found');
    res.json({
      candidateId: user.id,
      name: user.name,
      phone: user.phone,
      email: user.email,
      applicationNo: user.application_no,
    });
  })
);

router.get(
  '/internal/candidates/contacts',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 500), 2000);
    const cursor = String(req.query.cursor ?? '00000000-0000-0000-0000-000000000000');
    const result = await pool.query(
      `SELECT id, name, phone, email, application_no
         FROM users
        WHERE role = 'candidate' AND id > $1
        ORDER BY id
        LIMIT $2`,
      [cursor, limit]
    );
    res.json({
      contacts: result.rows.map((row) => ({
        candidateId: row.id,
        name: row.name,
        phone: row.phone,
        email: row.email,
        applicationNo: row.application_no,
      })),
      nextCursor: result.rows.length === limit ? result.rows[result.rows.length - 1].id : null,
    });
  })
);

router.get(
  '/internal/candidates/contacts/by-ids',
  asyncHandler(async (req, res) => {
    const ids = String(req.query.ids ?? '').split(',').filter(Boolean);
    if (ids.length === 0) return res.json({ contacts: [] });
    const result = await pool.query(
      `SELECT id, name, phone, email, application_no FROM users WHERE id = ANY($1::uuid[])`,
      [ids]
    );
    res.json({
      contacts: result.rows.map((row) => ({
        candidateId: row.id,
        name: row.name,
        phone: row.phone,
        email: row.email,
        applicationNo: row.application_no,
      })),
    });
  })
);

router.post(
  '/internal/candidates',
  asyncHandler(async (req, res) => {
    const { id, applicationNo, name, phone, email, password = 'candidate123' } = req.body ?? {};
    if (!applicationNo || !name) throw badRequest('applicationNo and name are required');
    const userId = id ?? newId();
    const passwordHash = bcrypt.hashSync(String(password), 8);
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, role, name, email, phone, password_hash, application_no)
         VALUES ($1, 'candidate', $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [userId, name, email ?? null, phone ?? null, passwordHash, applicationNo]
      );
      await appendOutbox(client, 'identity', {
        type: 'candidate.registered',
        aggregateType: 'candidate',
        aggregateId: userId,
        payload: { candidateId: userId, applicationNo, name, phone: phone ?? '', email },
      });
    });
    res.status(201).json({ id: userId, applicationNo });
  })
);

router.post(
  '/api/v1/admin/users',
  authRequired,
  roles('admin'),
  asyncHandler(async (req, res) => {
    const { name, email, password, role, departmentId } = req.body ?? {};
    if (!name || !email || !password || !role) {
      throw badRequest('name, email, password and role are required');
    }
    const id = newId();
    await pool.query(
      `INSERT INTO users (id, role, name, email, phone, password_hash, department_id)
       VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
      [id, role, name, email, bcrypt.hashSync(String(password), 8), departmentId ?? null]
    );
    res.status(201).json({ id });
  })
);

router.get(
  '/api/v1/admin/users',
  authRequired,
  roles('admin'),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT id, role, name, email, application_no, department_id, created_at
         FROM users ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ users: result.rows });
  })
);

const app = createApp({ name: 'identity', pool, routes: router });
const server = startHttp(app, servicePort('identity'), 'identity');
const relay = startOutboxRelay({ pool, producer: 'identity', redisUrl: config.redisUrl });

async function shutdown(): Promise<void> {
  logger.info('identity shutting down');
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
