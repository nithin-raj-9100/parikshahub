import type { Redis } from 'ioredis';

const TOKEN_BUCKET = `
local key = KEYS[1]
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then tokens = burst end
if ts == nil then ts = now end
local delta = math.max(0, now - ts)
tokens = math.min(burst, tokens + delta * rate)
if tokens < 1 then
  redis.call('HSET', key, 'tokens', tokens, 'ts', now)
  redis.call('EXPIRE', key, ttl)
  return 0
end
tokens = tokens - 1
redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', key, ttl)
return 1
`;

export async function acquireToken(
  redis: Redis,
  key: string,
  ratePerSecond: number,
  burst = Math.max(1, Math.ceil(ratePerSecond / 10))
): Promise<boolean> {
  const now = Date.now() / 1000;
  const ttl = Math.ceil(burst / ratePerSecond) + 10;
  const result = await redis.eval(
    TOKEN_BUCKET,
    1,
    `ratelimit:${key}`,
    ratePerSecond,
    burst,
    now,
    ttl
  );
  return Number(result) === 1;
}

export async function setPaused(redis: Redis, key: string, untilMs: number): Promise<void> {
  const ttl = Math.max(1, untilMs - Date.now());
  await redis.set(`ratelimit:pause:${key}`, '1', 'PX', ttl);
}

export async function isPaused(redis: Redis, key: string): Promise<boolean> {
  return (await redis.exists(`ratelimit:pause:${key}`)) === 1;
}

export async function acquireWithWait(
  redis: Redis,
  key: string,
  ratePerSecond: number,
  timeoutMs = 30_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPaused(redis, key)) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    if (await acquireToken(redis, key, ratePerSecond)) return true;
    await new Promise((r) => setTimeout(r, Math.ceil(1000 / ratePerSecond)));
  }
  return false;
}
