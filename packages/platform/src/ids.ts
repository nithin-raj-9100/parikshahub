import { randomUUID } from 'node:crypto';

export function newId(): string {
  return randomUUID();
}

export function newEventId(): string {
  return `evt_${randomUUID()}`;
}

export function newTraceId(): string {
  return randomUUID();
}

export function applicationNo(examId: string, sequence: number): string {
  const compact = examId.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase() || 'EXAM';
  return `APP-${compact}-${String(sequence).padStart(7, '0')}`;
}

export function parseTraceparent(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const parts = header.split('-');
  if (parts.length >= 4 && parts[1] && parts[1].length === 32) return parts[1];
  return undefined;
}

export function toTraceparent(traceId: string): string {
  const span = randomUUID().replace(/-/g, '').slice(0, 16);
  return `00-${traceId.replace(/-/g, '')}-${span}-01`;
}
