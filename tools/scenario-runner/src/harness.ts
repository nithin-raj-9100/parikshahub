import { config } from '@pariksha/platform';
import type { World } from './world.js';

export const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
export const INTERNAL_TOKEN = config.internalToken;

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 180_000,
  intervalMs = 1000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (predicate(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `${label} timed out${lastError ? `: ${String(lastError)}` : `: ${JSON.stringify(last)}`}`
  );
}

export class Api {
  private token: string | null = null;

  constructor(public readonly baseUrl: string = BASE_URL) {}

  async login(login: string, password: string): Promise<string> {
    const response = await fetch(`${this.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login, password }),
    });
    const body = (await response.json()) as { token: string };
    if (!response.ok) throw new Error(`login failed: ${JSON.stringify(body)}`);
    return body.token;
  }

  async adminLogin(): Promise<string> {
    this.token = await this.login('admin@pariksha.local', 'admin123');
    return this.token;
  }

  setToken(token: string): void {
    this.token = token;
  }

  async get<T = any>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  async post<T = any>(path: string, body: unknown = {}): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!response.ok) {
      const error = new Error(
        `${method} ${path} -> ${response.status}: ${JSON.stringify(data)}`
      ) as Error & { status?: number; data?: unknown };
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data as T;
  }
}

export async function sim(
  port: number,
  path: string,
  body?: unknown
): Promise<unknown> {
  const response = await fetch(`http://localhost:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return response.json().catch(() => null);
}

export async function runAllocation(api: Api, examId: string, timeoutMs = 180_000): Promise<any> {
  const created = await api.post<{ runId: string }>('/api/v1/admin/allocation-runs', { examId });
  return waitFor(
    () => api.get<{ run: any }>(`/api/v1/admin/allocation-runs/${created.runId}`),
    (value) => ['completed', 'needs_attention', 'failed'].includes(value.run.status),
    'allocation run',
    timeoutMs,
    2000
  );
}

export async function generateCards(api: Api, examId: string): Promise<{ runId: string; total: number }> {
  return api.post('/api/v1/admin/card-runs', { examId });
}

export async function waitCardRun(api: Api, runId: string): Promise<any> {
  return waitFor(
    () => api.get<{ run: any }>(`/api/v1/admin/card-runs/${runId}`),
    (value) => ['completed', 'failed'].includes(value.run.status),
    'card run',
    600_000,
    2000
  );
}

export async function uploadScans(
  api: Api,
  world: World,
  seqs: number[],
  opts: {
    batchNo?: string;
    faults?: Record<string, unknown>;
    centreId?: string;
    shiftId?: number;
    answers?: (seq: number) => Record<string, string>;
  } = {}
): Promise<any> {
  return api.post('/api/v1/sim/hub/admin/upload-batch', {
    examId: world.examId,
    hubId: `${world.examId}-hub`,
    centreId: opts.centreId ?? world.centreIds[0],
    shiftId: opts.shiftId ?? 1,
    batchNo: opts.batchNo ?? `batch-${Date.now()}`,
    candidates: seqs.map((seq) => ({
      candidateId: world.candidateId(seq),
      answers: opts.answers?.(seq),
    })),
    faults: opts.faults ?? {},
  });
}

export async function activateRelease(api: Api, releaseId: string): Promise<any> {
  return api.post(`/api/v1/admin/key-releases/${releaseId}/activate`);
}

export async function waitScoring(api: Api, examId: string): Promise<any> {
  return waitFor(
    () => api.get<{ runs: any[] }>(`/api/v1/admin/scoring-runs?examId=${encodeURIComponent(examId)}`),
    (value) => value.runs.some((run) => run.status === 'completed' && run.total > 0),
    'scoring run',
    300_000,
    1500
  );
}

export async function normalise(api: Api, examId: string, reason = 'scenario normalisation'): Promise<any> {
  return api.post('/api/v1/admin/normalisations', { examId, reason });
}

export async function buildRevision(
  api: Api,
  examId: string,
  reason = 'scenario revision'
): Promise<{ id: string; revisionNo: number }> {
  return api.post('/api/v1/admin/result-revisions', { examId, reason });
}

export async function publishRevision(
  api: Api,
  revisionId: string,
  announcedAt?: string
): Promise<any> {
  return api.post(`/api/v1/admin/result-revisions/${revisionId}/publish`, { announcedAt });
}

export async function candidateToken(api: Api, world: World, seq: number): Promise<string> {
  return api.login(world.applicationNo(seq), 'candidate123');
}

export async function fullPipeline(
  api: Api,
  world: World,
  opts: { seqs: number[]; publish?: boolean; reason?: string; announcedAt?: string }
): Promise<{ releaseId: string; revisionId: string; revisionNo: number }> {
  await runAllocation(api, world.examId);
  await uploadScans(api, world, opts.seqs);
  await activateRelease(api, world.releaseId);
  await waitScoring(api, world.examId);
  await normalise(api, world.examId);
  const revision = await buildRevision(api, world.examId, opts.reason ?? 'scenario publication');
  if (opts.publish !== false) {
    await publishRevision(api, revision.id, opts.announcedAt);
  }
  return { releaseId: world.releaseId, revisionId: revision.id, revisionNo: revision.revisionNo };
}

export async function invariants(api: Api): Promise<any> {
  return api.get('/api/v1/admin/invariants');
}
