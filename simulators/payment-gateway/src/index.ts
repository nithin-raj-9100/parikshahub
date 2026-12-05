import 'dotenv/config';
import express from 'express';
import { createHmac, randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4101);
const SECRET = process.env.PAYMENT_GATEWAY_SECRET ?? 'pariksha-gateway-secret';

interface Charge {
  idempotencyKey: string;
  intentId: string;
  amountPaise: number;
  providerPaymentId: string;
  status: 'succeeded' | 'failed' | 'refunded';
  callbackUrl: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  refundedAt?: number;
  refundId?: string;
}

interface Faults {
  down: boolean;
  timeout: boolean;
  failNext: boolean;
  duplicateCallback: boolean;
  callbackDelayMs: number;
  duplicateDelayMs: number;
  statusConflict: boolean;
}

const faults: Faults = {
  down: false,
  timeout: false,
  failNext: false,
  duplicateCallback: false,
  callbackDelayMs: 100,
  duplicateDelayMs: 3_600_000,
  statusConflict: false,
};

const charges = new Map<string, Charge>();
const refunds = new Map<string, { refundId: string; paymentId: string; amountPaise: number }>();
let simOffsetMs = 0;
const scheduled: Array<{ dueAt: number; charge: Charge; eventId: string; status: string }> = [];

const app = express();
app.use(express.json({ limit: '2mb' }));

function simNow(): number {
  return Date.now() + simOffsetMs;
}

function sign(raw: string): string {
  return createHmac('sha256', SECRET).update(raw).digest('hex');
}

function callback(charge: Charge, status: string, eventId: string): void {
  const payload = {
    eventId,
    intentId: charge.intentId,
    status,
    providerPaymentId: charge.providerPaymentId,
    amountPaise: charge.amountPaise,
    reason: status === 'failed' ? 'simulated failure' : undefined,
  };
  const raw = JSON.stringify(payload);
  void fetch(charge.callbackUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(raw) },
    body: raw,
  }).catch(() => undefined);
}

function schedule(charge: Charge, status: string, delayMs: number, eventId: string): void {
  scheduled.push({ dueAt: simNow() + delayMs, charge, eventId, status });
}

function flushDue(): void {
  const now = simNow();
  for (let i = scheduled.length - 1; i >= 0; i--) {
    const item = scheduled[i];
    if (item.dueAt <= now) {
      scheduled.splice(i, 1);
      callback(item.charge, item.status, item.eventId);
    }
  }
}
setInterval(flushDue, 100).unref();

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'payment-gateway-sim' }));

app.post('/payments', (req, res) => {
  if (faults.down) {
    res.status(503).json({ error: 'gateway down' });
    return;
  }
  const { intentId, amountPaise, idempotencyKey, callbackUrl, metadata } = req.body ?? {};
  if (!intentId || !idempotencyKey) {
    res.status(400).json({ error: 'intentId and idempotencyKey are required' });
    return;
  }
  let charge = charges.get(idempotencyKey);
  if (!charge) {
    const status = faults.failNext ? 'failed' : 'succeeded';
    faults.failNext = false;
    charge = {
      idempotencyKey,
      intentId,
      amountPaise: Number(amountPaise ?? 0),
      providerPaymentId: `pp_${randomUUID()}`,
      status,
      callbackUrl: String(callbackUrl),
      metadata: metadata ?? {},
      createdAt: simNow(),
    };
    charges.set(idempotencyKey, charge);
    const eventId = `evt_${randomUUID()}`;
    schedule(charge, status, faults.callbackDelayMs, eventId);
    if (faults.duplicateCallback) {
      schedule(charge, status, faults.callbackDelayMs + faults.duplicateDelayMs, `evt_${randomUUID()}`);
    }
  }

  if (faults.timeout) {
    setTimeout(() => res.destroy(), 7000);
    return;
  }
  res.json({
    providerIntentId: `pi_${charge.intentId}`,
    providerPaymentId: charge.providerPaymentId,
    status: charge.status,
  });
});

app.get('/payments/:idempotencyKey', (req, res) => {
  if (faults.down) {
    res.status(503).json({ error: 'gateway down' });
    return;
  }
  const charge = charges.get(req.params.idempotencyKey);
  if (!charge) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({
    status: faults.statusConflict
      ? charge.status === 'succeeded'
        ? 'failed'
        : 'succeeded'
      : charge.status,
    providerPaymentId: charge.providerPaymentId,
    reason: faults.statusConflict ? 'status disagreement injected' : undefined,
  });
});

app.post('/refunds', (req, res) => {
  if (faults.down) {
    res.status(503).json({ error: 'gateway down' });
    return;
  }
  const { refundId, paymentId, amountPaise, idempotencyKey } = req.body ?? {};
  const key = String(idempotencyKey ?? refundId);
  const existing = refunds.get(key);
  if (existing) {
    res.json({ providerRefundId: existing.refundId, status: 'succeeded' });
    return;
  }
  const charge = [...charges.values()].find((c) => c.providerPaymentId === paymentId);
  if (charge) {
    charge.status = 'refunded';
    charge.refundedAt = simNow();
    charge.refundId = refundId;
  }
  const providerRefundId = `rf_${randomUUID()}`;
  refunds.set(key, { refundId, paymentId, amountPaise: Number(amountPaise ?? 0) });
  res.json({ providerRefundId, status: 'succeeded' });
});

app.get('/admin/ledger', (_req, res) => {
  res.json({
    charges: [...charges.values()],
    refunds: [...refunds.entries()].map(([key, value]) => ({ key, ...value })),
    scheduled: scheduled.length,
    simOffsetMs,
  });
});

app.get('/admin/faults', (_req, res) => res.json(faults));
app.post('/admin/faults', (req, res) => {
  Object.assign(faults, req.body ?? {});
  res.json(faults);
});
app.post('/admin/advance', (req, res) => {
  simOffsetMs += Number(req.body?.ms ?? 0);
  flushDue();
  res.json({ simOffsetMs });
});
app.post('/admin/reset', (_req, res) => {
  charges.clear();
  refunds.clear();
  scheduled.length = 0;
  simOffsetMs = 0;
  Object.assign(faults, {
    down: false,
    timeout: false,
    failNext: false,
    duplicateCallback: false,
    callbackDelayMs: 100,
    duplicateDelayMs: 3_600_000,
    statusConflict: false,
  });
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`payment-gateway-sim listening on ${PORT}`));
