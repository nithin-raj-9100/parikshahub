import { Router } from 'express';
import type { Pool } from 'pg';

export async function recordTrace(
  pool: Pool,
  traceId: string,
  service: string,
  span: string,
  detail: Record<string, unknown> = {}
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO trace_events (trace_id, service, span, detail) VALUES ($1,$2,$3,$4)`,
      [traceId, service, span, JSON.stringify(detail)]
    );
  } catch {
    // tracing must never break the request path
  }
}

export function traceRouter(pool: Pool, service: string): Router {
  const router = Router();

  router.get('/internal/trace/:traceId', async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT trace_id, service, span, detail, created_at
           FROM trace_events WHERE trace_id = $1 ORDER BY id ASC LIMIT 500`,
        [req.params.traceId]
      );
      res.json({ traceId: req.params.traceId, service, events: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/internal/trace', async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit ?? 50), 200);
      const result = await pool.query(
        `SELECT trace_id, min(created_at) AS first_seen, max(created_at) AS last_seen, count(*)::int AS spans
           FROM trace_events GROUP BY trace_id ORDER BY last_seen DESC LIMIT $1`,
        [limit]
      );
      res.json({ service, traces: result.rows });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
