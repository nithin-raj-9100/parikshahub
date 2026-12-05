import { Queue, Worker, type ConnectionOptions, type Job, type JobsOptions } from 'bullmq';
import { QUEUES } from '@pariksha/contracts';
import { config } from './config.js';
import { logger } from './logger.js';

const queues = new Map<string, Queue>();
const workers: Worker[] = [];

export function redisConnectionFromUrl(url: string): ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username || undefined,
    password: parsed.password || undefined,
    db: parsed.pathname ? Number(parsed.pathname.replace('/', '') || 0) : 0,
    maxRetriesPerRequest: null,
  };
}

export function getQueue(name: string): Queue {
  const existing = queues.get(name);
  if (existing) return existing;
  const queue = new Queue(name, {
    connection: redisConnectionFromUrl(config.redisUrl),
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600, count: 10_000 },
    },
  });
  queue.on('error', (error) => logger.warn({ queue: name, err: error }, 'queue error'));
  queues.set(name, queue);
  return queue;
}

export async function enqueue<T>(
  queueName: string,
  jobName: string,
  data: T,
  opts: JobsOptions = {}
): Promise<Job<T>> {
  const queue = getQueue(queueName);
  return queue.add(jobName, data, opts);
}

export function createWorker<T>(
  queueName: string,
  processor: (job: Job<T>) => Promise<unknown>,
  opts: { concurrency?: number; limiter?: { max: number; duration: number } } = {}
): Worker<T> {
  const worker = new Worker<T>(queueName, processor, {
    connection: redisConnectionFromUrl(config.redisUrl),
    concurrency: opts.concurrency ?? 1,
    limiter: opts.limiter,
    lockDuration: 300_000,
    stalledInterval: 30_000,
    maxStalledCount: 3,
  });
  worker.on('failed', (job, error) => {
    logger.error({ queue: queueName, jobId: job?.id, err: error }, 'job failed');
    if (job && job.attemptsMade >= (job.opts.attempts ?? 5)) {
      void getQueue(QUEUES.deadletter)
        .add(
          'dead',
          {
            sourceQueue: queueName,
            jobId: job.id,
            name: job.name,
            data: job.data,
            error: error.message,
          },
          { jobId: `dl-${queueName}-${job.id}`.replace(/[^a-zA-Z0-9-]/g, '-') }
        )
        .catch(() => undefined);
    }
  });
  worker.on('error', (error) => logger.error({ queue: queueName, err: error }, 'worker error'));
  workers.push(worker);
  return worker;
}

export async function closeQueues(): Promise<void> {
  await Promise.all(workers.map((w) => w.close().catch(() => undefined)));
  await Promise.all([...queues.values()].map((q) => q.close().catch(() => undefined)));
  queues.clear();
}
