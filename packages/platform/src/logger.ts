import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';
import { config } from './config.js';

interface TraceStore {
  traceId: string;
}

export const traceStorage = new AsyncLocalStorage<TraceStore>();

export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}

export function runWithTrace<T>(traceId: string, fn: () => T): T {
  return traceStorage.run({ traceId }, fn);
}

export const logger = pino({
  level: config.logLevel,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin() {
    const traceId = currentTraceId();
    return traceId ? { traceId } : {};
  },
});

export function serviceLogger(service: string) {
  return logger.child({ service });
}
