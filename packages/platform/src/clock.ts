import { Redis } from 'ioredis';
import { config } from './config.js';

const OFFSET_KEY = 'pariksha:clock:offset_ms';

export class Clock {
  private redis: Redis;
  private cachedOffset = 0;
  private cachedAt = 0;

  constructor(url: string = config.redisUrl) {
    this.redis = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: false });
    this.redis.on('error', () => {
      // handled gracefully on refresh()
    });
  }

  private async refresh(): Promise<void> {
    if (Date.now() - this.cachedAt < 1000) return;
    try {
      const value = await this.redis.get(OFFSET_KEY);
      this.cachedOffset = Number(value ?? 0);
    } catch {
      this.cachedOffset = 0;
    }
    this.cachedAt = Date.now();
  }

  async nowMs(): Promise<number> {
    await this.refresh();
    return Date.now() + this.cachedOffset;
  }

  async now(): Promise<Date> {
    return new Date(await this.nowMs());
  }

  async nowIso(): Promise<string> {
    return (await this.now()).toISOString();
  }

  async getOffset(): Promise<number> {
    await this.refresh();
    return this.cachedOffset;
  }

  async setOffset(offsetMs: number): Promise<void> {
    await this.redis.set(OFFSET_KEY, String(offsetMs));
    this.cachedAt = 0;
  }

  async advance(ms: number): Promise<number> {
    const current = Number((await this.redis.get(OFFSET_KEY)) ?? 0);
    const next = current + ms;
    await this.redis.set(OFFSET_KEY, String(next));
    this.cachedAt = 0;
    return next;
  }

  async reset(): Promise<void> {
    await this.redis.del(OFFSET_KEY);
    this.cachedAt = 0;
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }
}

export async function sleepUntil(clock: Clock, iso: string): Promise<void> {
  const target = new Date(iso).getTime();
  for (;;) {
    const now = await clock.nowMs();
    if (now >= target) return;
    await new Promise((r) => setTimeout(r, Math.min(1000, target - now)));
  }
}
