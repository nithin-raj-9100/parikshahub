import { Redis } from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import type { EventEnvelope, EventType } from '@pariksha/contracts';
import { logger } from './logger.js';
import { withInbox } from './inbox.js';
import { DEAD_LETTER_STREAM, EVENT_STREAM, publishEvent } from './outbox.js';

export type EventHandler = (event: EventEnvelope, client: PoolClient) => Promise<void>;

function field(fields: string[], name: string): string | undefined {
  const index = fields.indexOf(name);
  return index >= 0 ? fields[index + 1] : undefined;
}

export class EventConsumer {
  private redis: Redis;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private attempts = new Map<string, number>();
  private readonly stream: string;

  constructor(
    private readonly opts: {
      redisUrl: string;
      pool: Pool;
      group: string;
      consumer: string;
      handlers: Partial<Record<EventType, EventHandler>>;
      stream?: string;
    }
  ) {
    this.redis = new Redis(opts.redisUrl, { maxRetriesPerRequest: null });
    this.redis.on('error', (error) => {
      logger.warn({ err: error, group: this.opts.group }, 'event consumer redis error');
    });
    this.stream = opts.stream ?? EVENT_STREAM;
  }

  async start(): Promise<void> {
    await this.ensureGroup();
    this.running = true;
    this.loopPromise = this.loop();
    logger.info({ group: this.opts.group }, 'event consumer started');
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loopPromise?.catch(() => undefined);
    this.redis.disconnect();
  }

  private async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', this.stream, this.opts.group, '$', 'MKSTREAM');
    } catch (error) {
      if (!String(error).includes('BUSYGROUP')) throw error;
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.reclaim();
        const response = (await this.redis.xreadgroup(
          'GROUP',
          this.opts.group,
          this.opts.consumer,
          'COUNT',
          20,
          'BLOCK',
          2000,
          'STREAMS',
          this.stream,
          '>'
        )) as Array<[string, Array<[string, string[]]>]> | null;
        if (!response) continue;
        for (const [, messages] of response) {
          for (const [id, fields] of messages) {
            await this.handle(id, fields);
          }
        }
      } catch (error) {
        if (!this.running) return;
        logger.error({ err: error, group: this.opts.group }, 'event consumer loop error');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  private async reclaim(): Promise<void> {
    try {
      const result = (await this.redis.xautoclaim(
        this.stream,
        this.opts.group,
        this.opts.consumer,
        60_000,
        '0-0',
        'COUNT',
        20
      )) as [string, Array<[string, string[]]>, string[]];
      const messages = result[1];
      for (const [id, fields] of messages) {
        await this.handle(id, fields);
      }
    } catch (error) {
      if (!String(error).includes('NOGROUP')) {
        logger.warn({ err: error, group: this.opts.group }, 'xaautoclaim failed');
      }
    }
  }

  private async handle(id: string, fields: string[]): Promise<void> {
    const raw = field(fields, 'event');
    if (!raw) {
      await this.redis.xack(this.stream, this.opts.group, id);
      return;
    }
    let event: EventEnvelope;
    try {
      event = JSON.parse(raw) as EventEnvelope;
    } catch {
      logger.warn({ id }, 'unparseable event; moving to dead letter');
      await this.deadLetter(id, raw, 'unparseable');
      return;
    }
    const handler = this.opts.handlers[event.type];
    if (!handler) {
      await this.redis.xack(this.stream, this.opts.group, id);
      return;
    }
    try {
      const outcome = await withInbox(
        this.opts.pool,
        `${this.opts.group}:${event.type}:v${event.version}`,
        event.id,
        (client) => handler(event, client)
      );
      await this.redis.xack(this.stream, this.opts.group, id);
      this.attempts.delete(id);
      if (!outcome.processed) {
        logger.debug({ id, type: event.type }, 'duplicate event ignored');
      }
    } catch (error) {
      const count = (this.attempts.get(id) ?? 0) + 1;
      this.attempts.set(id, count);
      logger.error(
        { err: error, id, type: event.type, attempt: count },
        'event handler failed'
      );
      if (count >= 5) {
        await this.deadLetter(id, raw, String(error));
      }
    }
  }

  private async deadLetter(id: string, raw: string, reason: string): Promise<void> {
    try {
      await this.redis.xadd(
        DEAD_LETTER_STREAM,
        'MAXLEN',
        '~',
        '100000',
        '*',
        'event',
        raw,
        'reason',
        reason,
        'source',
        this.stream,
        'group',
        this.opts.group
      );
    } catch (error) {
      logger.error({ err: error }, 'failed to write dead letter');
    }
    await this.redis.xack(this.stream, this.opts.group, id);
    this.attempts.delete(id);
  }
}

export async function emit(
  redis: Redis,
  event: EventEnvelope,
  stream = EVENT_STREAM
): Promise<void> {
  await publishEvent(redis, event, stream);
}
