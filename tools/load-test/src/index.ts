import autocannon, { type Result } from 'autocannon';

export interface LoadStepResult {
  endpoint: string;
  connections: number;
  durationSec: number;
  requestsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  status2xx: number;
  non2xx: number;
  errors: number;
  timeouts: number;
}

export interface LoadTestReport {
  baseUrl: string;
  startedAt: string;
  steps: LoadStepResult[];
  struggleThreshold: {
    endpoint: string;
    connections: number;
    reason: string;
  } | null;
}

function runAutocannon(opts: {
  url: string;
  connections: number;
  duration: number;
  headers?: Record<string, string>;
}): Promise<Result> {
  return new Promise((resolve, reject) => {
    autocannon(
      {
        url: opts.url,
        connections: opts.connections,
        duration: opts.duration,
        headers: opts.headers,
      },
      (err, result) => {
        if (err) reject(err);
        else resolve(result);
      }
    );
  });
}

export async function loginCandidate(
  baseUrl: string,
  login: string,
  password: string
): Promise<string> {
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password }),
  });
  if (!response.ok) {
    throw new Error(`Login failed (${response.status}): ${await response.text()}`);
  }
  const body = (await response.json()) as { token: string };
  return body.token;
}

export async function runLoadSuite(options: {
  baseUrl: string;
  connections: number[];
  durationSec: number;
  candidateLogin?: string;
  candidatePassword?: string;
  qrToken?: string;
}): Promise<LoadTestReport> {
  const base = options.baseUrl.replace(/\/$/, '');
  const steps: LoadStepResult[] = [];
  let struggleThreshold: LoadTestReport['struggleThreshold'] = null;

  const token = options.candidateLogin
    ? await loginCandidate(base, options.candidateLogin, options.candidatePassword ?? 'candidate123')
    : null;

  const targets: Array<{ name: string; url: string; headers?: Record<string, string> }> = [
    { name: 'GET /health', url: `${base}/health` },
  ];
  if (token) {
    targets.push({
      name: 'GET /api/v1/me/results',
      url: `${base}/api/v1/me/results`,
      headers: { authorization: `Bearer ${token}` },
    });
  }
  if (options.qrToken) {
    targets.push({
      name: 'GET /api/v1/public/verify',
      url: `${base}/api/v1/public/verify?token=${encodeURIComponent(options.qrToken)}`,
    });
  }

  for (const target of targets) {
    for (const conn of options.connections) {
      const res = await runAutocannon({
        url: target.url,
        connections: conn,
        duration: options.durationSec,
        headers: target.headers,
      });
      const step: LoadStepResult = {
        endpoint: target.name,
        connections: conn,
        durationSec: options.durationSec,
        requestsPerSec: Math.round(res.requests.average),
        p50Ms: res.latency.p50,
        p95Ms: Number((res.latency as unknown as Record<string, number>).p97_5 ?? res.latency.p90),
        p99Ms: res.latency.p99,
        maxMs: res.latency.max,
        status2xx: res['2xx'] ?? 0,
        non2xx: res.non2xx ?? 0,
        errors: res.errors ?? 0,
        timeouts: res.timeouts ?? 0,
      };
      steps.push(step);
      if (!struggleThreshold && (step.errors > 0 || step.timeouts > 0 || step.p99Ms > 500)) {
        struggleThreshold = {
          endpoint: target.name,
          connections: conn,
          reason:
            step.errors > 0 || step.timeouts > 0
              ? `errors=${step.errors}, timeouts=${step.timeouts}`
              : `p99 latency ${step.p99Ms}ms exceeded 500ms`,
        };
      }
    }
  }

  return {
    baseUrl: base,
    startedAt: new Date().toISOString(),
    steps,
    struggleThreshold,
  };
}
