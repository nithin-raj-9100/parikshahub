import 'dotenv/config';
import express from 'express';
import { createHash, createHmac, randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4102);
const SECRET = process.env.SMS_WEBHOOK_SECRET ?? 'pariksha-sms-secret';

interface Message {
  messageId: string;
  to: string;
  message: string;
  callbackUrl: string;
  status: 'accepted' | 'dropped' | 'failed';
  providerMessageId: string;
  createdAt: number;
}

const faults = {
  down: false,
  dropRate: Number(process.env.SIM_SMS_DROP_RATE ?? 0.02),
  ratePerSec: Number(process.env.SIM_SMS_RATE_PER_SEC ?? 100),
  receiptDelayMs: 2000,
  duplicateReceipt: false,
  failRate: 0,
};
const messages = new Map<string, Message>();
const scheduled: Array<{ dueAt: number; message: Message }> = [];
let simOffsetMs = 0;
let tokens = faults.ratePerSec;
let lastRefill = Date.now();

const app = express();
app.use(express.json({ limit: '2mb' }));

function sign(raw: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${raw}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function hashPercent(value: string): number {
  return createHash('sha256').update(value).digest().readUInt16BE(0) / 65535;
}

function takeToken(): boolean {
  const now = Date.now();
  tokens = Math.min(faults.ratePerSec, tokens + ((now - lastRefill) / 1000) * faults.ratePerSec);
  lastRefill = now;
  if (tokens < 1) return false;
  tokens -= 1;
  return true;
}

function receipt(message: Message): void {
  const payload = { messageId: message.messageId, status: 'delivered', providerMessageId: message.providerMessageId };
  const raw = JSON.stringify(payload);
  void fetch(message.callbackUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vendor-signature': sign(raw) },
    body: raw,
  }).catch(() => undefined);
}

function flush(): void {
  const now = Date.now() + simOffsetMs;
  for (let i = scheduled.length - 1; i >= 0; i--) {
    if (scheduled[i].dueAt <= now) {
      const item = scheduled.splice(i, 1)[0];
      receipt(item.message);
      if (faults.duplicateReceipt) {
        setTimeout(() => receipt(item.message), 500).unref();
      }
    }
  }
}
setInterval(flush, 100).unref();

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'sms-vendor-sim' }));

app.post('/send', (req, res) => {
  if (faults.down) {
    res.status(503).json({ error: 'vendor down' });
    return;
  }
  if (!takeToken()) {
    res.status(429).json({ error: 'rate limited' });
    return;
  }
  const { messageId, to, message, callbackUrl } = req.body ?? {};
  if (!messageId || !to || !callbackUrl) {
    res.status(400).json({ error: 'messageId, to and callbackUrl are required' });
    return;
  }
  if (hashPercent(`${messageId}:fail`) < faults.failRate) {
    res.status(500).json({ error: 'simulated vendor failure' });
    return;
  }
  const dropped = hashPercent(`${messageId}:drop`) < faults.dropRate;
  const record: Message = {
    messageId,
    to,
    message,
    callbackUrl,
    status: dropped ? 'dropped' : 'accepted',
    providerMessageId: `sms_${randomUUID()}`,
    createdAt: Date.now() + simOffsetMs,
  };
  messages.set(messageId, record);
  if (!dropped) {
    scheduled.push({ dueAt: Date.now() + simOffsetMs + faults.receiptDelayMs, message: record });
  }
  res.json({ status: 'accepted', providerMessageId: record.providerMessageId, dropped });
});

app.get('/admin/ledger', (_req, res) => {
  res.json({
    messages: [...messages.values()],
    scheduled: scheduled.length,
    faults,
    simOffsetMs,
  });
});
app.post('/admin/faults', (req, res) => {
  Object.assign(faults, req.body ?? {});
  res.json(faults);
});
app.post('/admin/advance', (req, res) => {
  simOffsetMs += Number(req.body?.ms ?? 0);
  flush();
  res.json({ simOffsetMs });
});
app.post('/admin/reset', (_req, res) => {
  messages.clear();
  scheduled.length = 0;
  simOffsetMs = 0;
  Object.assign(faults, {
    down: false,
    dropRate: Number(process.env.SIM_SMS_DROP_RATE ?? 0.02),
    ratePerSec: Number(process.env.SIM_SMS_RATE_PER_SEC ?? 100),
    receiptDelayMs: 2000,
    duplicateReceipt: false,
    failRate: 0,
  });
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`sms-vendor-sim listening on ${PORT}`));
