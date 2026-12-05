import 'dotenv/config';
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4105);
const SECRET = process.env.DEPARTMENT_WEBHOOK_SECRET ?? 'pariksha-demo-department-secret-change-me';

interface Received {
  id: number;
  event: string;
  timestamp: string;
  body: unknown;
  receivedAt: string;
}

const received: Received[] = [];
let down = false;
let counter = 0;

const app = express();

function verify(raw: Buffer, header: string): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((part) => part.split('=') as [string, string])
  );
  if (!parts.t || !parts.v1) return false;
  const expected = createHmac('sha256', SECRET).update(`${parts.t}.${raw.toString('utf8')}`).digest('hex');
  return expected.length === parts.v1.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'department-endpoint-sim', down }));

app.post('/notify', express.raw({ type: '*/*', limit: '16mb' }), (req, res) => {
  if (down) {
    res.status(503).json({ error: 'department endpoint down' });
    return;
  }
  const raw = req.body as Buffer;
  const signature = req.header('x-pariksha-signature') ?? '';
  if (!verify(raw, signature)) {
    res.status(401).json({ error: 'bad signature' });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'bad json' });
    return;
  }
  received.push({
    id: ++counter,
    event: req.header('x-pariksha-event') ?? 'unknown',
    timestamp: req.header('x-pariksha-timestamp') ?? '',
    body,
    receivedAt: new Date().toISOString(),
  });
  res.json({ ok: true, id: counter });
});

app.get('/admin/received', (_req, res) => res.json({ received }));
app.post('/admin/down', (req, res) => {
  down = Boolean(req.body?.down);
  res.json({ down });
});
app.post('/admin/reset', (_req, res) => {
  received.length = 0;
  down = false;
  counter = 0;
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`department-endpoint-sim listening on ${PORT}`));
