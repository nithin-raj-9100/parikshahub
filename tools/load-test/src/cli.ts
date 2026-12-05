import 'dotenv/config';
import { runLoadSuite } from './index.js';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const baseUrl = arg('url') ?? process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000';
  const durationSec = Number(arg('duration') ?? 8);
  const connections = (arg('connections') ?? '10,25,50,100,200')
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const candidateLogin = arg('login') ?? 'APP-DEMO-0000001';
  const candidatePassword = arg('password') ?? 'candidate123';
  const qrToken = arg('qr-token');

  console.log(`ParikshaHub load test · ${baseUrl} · connections=[${connections.join(',')}] · ${durationSec}s/step`);
  const report = await runLoadSuite({
    baseUrl,
    connections,
    durationSec,
    candidateLogin,
    candidatePassword,
    qrToken,
  });

  console.log('\nEndpoint                  | Conn | Req/s  | p50ms | p99ms | 2xx    | non2xx | err');
  console.log('--------------------------+------+--------+-------+-------+--------+--------+----');
  for (const s of report.steps) {
    console.log(
      `${s.endpoint.padEnd(25)} | ${String(s.connections).padStart(4)} | ${String(s.requestsPerSec).padStart(6)} | ${String(s.p50Ms).padStart(5)} | ${String(s.p99Ms).padStart(5)} | ${String(s.status2xx).padStart(6)} | ${String(s.non2xx).padStart(6)} | ${s.errors + s.timeouts}`
    );
  }
  console.log('\n' + JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
