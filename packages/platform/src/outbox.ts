import { Redis } from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import type { EventEnvelope, EventType, ServiceName } from '@pariksha/contracts';
import { currentTraceId, logger } from './logger.js';
import { newEventId, newTraceId, toTraceparent } from './ids.js';

export const EVENT_STREAM = 'pariksha:events';
export const DEAD_LETTER_STREAM = 'pariksha:events:dlq';

export interface OutboxInput {
  type: EventType;
  version?: number;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  occurredAt?: string;
  correlationId?: string;
  causationId?: string;
  traceparent?: string;
}

export async function appendOutbox(
  client: PoolClient,
  producer: ServiceName,
  input: OutboxInput
): Promise<string> {
  const id = newEventId();
  const correlationId = input.correlationId ?? currentTraceId() ?? newTraceId();
  const headers = {
    correlationId,
    causationId: input.causationId,
    traceparent: input.traceparent ?? toTraceparent(correlationId),
  };
  await client.query(
    `INSERT INTO outbox
       (id, event_type, event_version, aggregate_type, aggregate_id, payload, headers, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      input.type,
      input.version ?? 1,
      input.aggregateType,
      input.aggregateId,
      JSON.stringify(input.payload),
      JSON.stringify(headers),
      input.occurredAt ?? new Date().toISOString(),
    ]
  );
  return id;
}

interface OutboxRow {
  id: string;
  event_type: EventType;
  event_version: number;
  aggregate_type: string;
  aggregate_id: string;
  payload: unknown;
  headers: { correlationId?: string; causationId?: string; traceparent?: string };
  occurred_at: Date;
}

export function startOutboxRelay(opts: {
  pool: Pool;
  producer: ServiceName;
  redisUrl: string;
  intervalMs?: number;
}): { stop: () => Promise<void> } {
  const redis = new Redis(opts.redisUrl, { maxRetriesPerRequest: null });
  redis.on('error', (error) => {
    logger.warn({ err: error, producer: opts.producer }, 'outbox redis error');
  });
  const intervalMs = opts.intervalMs ?? 200;
  let running = true;
  let busy = false;
  let lockClient: PoolClient | null = null;
  let timer: NodeJS.Timeout | null = null;

  const releaseLockClient = (destroy = false): void => {
    const client = lockClient;
    lockClient = null;
    if (!client) return;
    try {
      client.release(destroy);
    } catch {
      // ignore release errors on broken socket
    }
  };

  const acquireAndStart = async (): Promise<void> => {
    while (running && !lockClient) {
      try {
        const client = await opts.pool.connect();
        client.on('error', (error) => {
          logger.warn({ err: error, producer: opts.producer }, 'outbox lock client error; reconnecting');
          if (lockClient === client) {
            releaseLockClient(true);
            void acquireAndStart();
          }
        });
        const lock = await client.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock(hashtext($1)) AS locked`,
          [`pariksha:outbox:${opts.producer}`]
        );
        if (!lock.rows[0]?.locked) {
          logger.warn({ producer: opts.producer }, 'outbox relay already owned by another replica');
          client.release();
          return;
        }
        lockClient = client;
        if (!timer) {
          timer = setInterval(() => void relay(), intervalMs);
        }
        void relay();
        return;
      } catch (error) {
        logger.error({ err: error, producer: opts.producer }, 'outbox relay failed to start; retrying');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };

  const relay = async (): Promise<void> => {
    if (busy || !running || !lockClient) return;
    busy = true;
    try {
      await lockClient.query('BEGIN');
      const result = await lockClient.query<OutboxRow>(
        `SELECT id, event_type, event_version, aggregate_type, aggregate_id, payload, headers, occurred_at
           FROM outbox
          WHERE published_at IS NULL
          ORDER BY occurred_at, id
          LIMIT 100
          FOR UPDATE SKIP LOCKED`
      );
      for (const row of result.rows) {
        const envelope: EventEnvelope = {
          id: row.id,
          type: row.event_type,
          version: row.event_version,
          occurredAt: new Date(row.occurred_at).toISOString(),
          producer: opts.producer,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          correlationId: row.headers?.correlationId ?? newTraceId(),
          causationId: row.headers?.causationId,
          traceparent: row.headers?.traceparent,
          payload: row.payload,
        };
        await redis.xadd(
          EVENT_STREAM,
          'MAXLEN',
          '~',
          '200000',
          '*',
          'event',
          JSON.stringify(envelope)
        );
        await lockClient.query(
          `UPDATE outbox SET published_at = now(), attempts = attempts + 1 WHERE id = $1`,
          [row.id]
        );
      }
      await lockClient.query('COMMIT');
    } catch (error) {
      await lockClient?.query('ROLLBACK').catch(() => undefined);
      logger.error({ err: error, producer: opts.producer }, 'outbox relay failed');
      const code = (error as { code?: string })?.code;
      if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === '57P01' || String(error).includes('Connection terminated')) {
        releaseLockClient(true);
        void acquireAndStart();
      }
    } finally {
      busy = false;
    }
  };

  void acquireAndStart();

  return {
    async stop() {
      running = false;
      if (timer) clearInterval(timer);
      if (lockClient) {
        await lockClient.query(`SELECT pg_advisory_unlock(hashtext($1))`, [
          `pariksha:outbox:${opts.producer}`,
        ]).catch(() => undefined);
        releaseLockClient();
      }
      redis.disconnect();
    },
  };
}

export async function publishEvent(
  redis: Redis,
  event: EventEnvelope,
  stream = EVENT_STREAM
): Promise<void> {
  await redis.xadd(stream, 'MAXLEN', '~', '200000', '*', 'event', JSON.stringify(event));
}
