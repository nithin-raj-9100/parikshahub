import { spawn } from 'node:child_process';
import path from 'node:path';

process.env.DEV = '1';
const supervisor = spawn('npx', ['tsx', path.join(process.cwd(), 'tools/supervisor/src/index.ts')], {
  stdio: 'inherit',
  env: { ...process.env, DEV: '1' },
});
supervisor.on('exit', (code) => process.exit(code ?? 0));
