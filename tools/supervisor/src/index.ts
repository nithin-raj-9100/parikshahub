import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const DEV = process.env.DEV === '1';
const root = process.cwd();
const gatewayPort = Number(process.env.GATEWAY_PORT ?? process.env.PORT ?? 3000);
const publicBase =
  process.env.PUBLIC_BASE_URL ??
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${gatewayPort}`);

interface ProcSpec {
  name: string;
  kind: 'service' | 'simulator';
  port: number;
}

const specs: ProcSpec[] = [
  { name: 'identity', kind: 'service', port: 3001 },
  { name: 'application', kind: 'service', port: 3002 },
  { name: 'payment', kind: 'service', port: 3003 },
  { name: 'allocation', kind: 'service', port: 3004 },
  { name: 'admitcard', kind: 'service', port: 3005 },
  { name: 'scanning', kind: 'service', port: 3006 },
  { name: 'scoring', kind: 'service', port: 3007 },
  { name: 'notification', kind: 'service', port: 3008 },
  { name: 'readmodel', kind: 'service', port: 3009 },
  { name: 'gateway', kind: 'service', port: gatewayPort },
  { name: 'payment-gateway', kind: 'simulator', port: 4101 },
  { name: 'sms-vendor', kind: 'simulator', port: 4102 },
  { name: 'whatsapp-vendor', kind: 'simulator', port: 4103 },
  { name: 'scanning-hub', kind: 'simulator', port: 4104 },
  { name: 'department-endpoint', kind: 'simulator', port: 4105 },
];

const children = new Map<string, ChildProcess>();
let shuttingDown = false;

function commandFor(spec: ProcSpec): { command: string; args: string[] } {
  if (DEV) {
    return {
      command: 'npx',
      args: ['tsx', path.join(root, spec.kind === 'service' ? 'services' : 'simulators', spec.name, 'src/index.ts')],
    };
  }
  return {
    command: 'node',
    args: [path.join(root, spec.kind === 'service' ? 'services' : 'simulators', spec.name, 'dist/index.js')],
  };
}

function start(spec: ProcSpec): void {
  if (shuttingDown) return;
  const { command, args } = commandFor(spec);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PUBLIC_BASE_URL: publicBase,
    [`${spec.name.toUpperCase().replace(/-/g, '_')}_PORT`]: String(spec.port),
    PORT: String(spec.port),
  };
  if (spec.kind === 'service') env[`${spec.name.toUpperCase()}_PORT`] = String(spec.port);
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.set(spec.name, child);
  const prefix = `[${spec.name}]`;
  child.stdout?.on('data', (chunk) => process.stdout.write(`${prefix} ${chunk}`));
  child.stderr?.on('data', (chunk) => process.stderr.write(`${prefix} ${chunk}`));
  child.on('exit', (code, signal) => {
    children.delete(spec.name);
    if (shuttingDown) return;
    process.stderr.write(`${prefix} exited (${code ?? signal}); restarting in 2s\n`);
    setTimeout(() => start(spec), 2000);
  });
  child.on('error', (error) => {
    process.stderr.write(`${prefix} spawn error: ${String(error)}\n`);
  });
}

for (const spec of specs) start(spec);

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

process.stdout.write(`supervisor started ${specs.length} processes (public: ${publicBase})\n`);
