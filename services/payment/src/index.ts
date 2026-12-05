import 'dotenv/config';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import {
  EventConsumer,
  appendOutbox,
  asyncHandler,
  authRequired,
  badRequest,
  conflict,
  config,
  createApp,
  createDb,
  databaseUrlFor,
  logger,
  notFound,
  requireInternal,
  roles,
  servicePort,
  serviceUrl,
  startHttp,
  startOutboxRelay,
  waitForDb,
  withTransaction,
} from '@pariksha/platform';
import {
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  type EventEnvelope,
} from '@pariksha/contracts';

const { pool } = createDb(databaseUrlFor('payment'));
await waitForDb(pool);

interface IntentRow {
  id: string;
  application_id: string;
  candidate_id: string;
  purpose: string;
  subject_id: string | null;
  amount_paise: number;
  status: string;
  idempotency_key: string;
  provider_intent_id: string | null;
}

function gatewaySignature(raw: Buffer): string {
  return createHmac('sha256', config.paymentGatewaySecret).update(raw).digest('hex');
}

async function callGateway(path: string, body: unknown): Promise<Response> {
  return fetch(`${config.simulator.paymentGatewayUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-secret': config.paymentGatewaySecret },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

async function getIntent(intentId: string): Promise<IntentRow | null> {
  const result = await pool.query<IntentRow>('SELECT * FROM payment_intents WHERE id = $1', [
    intentId,
  ]);
  return result.rows[0] ?? null;
}

async function createIntent(input: {
  applicationId: string;
  candidateId: string;
  purpose: 'exam_fee' | 'objection';
  subjectId?: string | null;
  amountPaise?: number;
}): Promise<IntentRow> {
  const amountPaise =
    input.amountPaise ??
    (input.purpose === 'exam_fee' ? EXAM_FEE_PAISE : OBJECTION_FEE_PAISE);
  const idempotencyKey =
    input.purpose === 'exam_fee'
      ? `exam_fee:${input.applicationId}`
      : `objection:${input.subjectId}`;
  const id = randomUUID();
  const inserted = await pool.query<IntentRow>(
    `INSERT INTO payment_intents
       (id, application_id, candidate_id, purpose, subject_id, amount_paise, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [
      id,
      input.applicationId,
      input.candidateId,
      input.purpose,
      input.subjectId ?? null,
      amountPaise,
      idempotencyKey,
    ]
  );
  let intent = inserted.rows[0];
  if (!intent) {
    const existing = await pool.query<IntentRow>(
      'SELECT * FROM payment_intents WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    intent = existing.rows[0];
  }
  if (['succeeded', 'refunded'].includes(intent.status)) return intent;

  try {
    const response = await callGateway('/payments', {
      intentId: intent.id,
      amountPaise: intent.amount_paise,
      idempotencyKey: intent.idempotency_key,
      callbackUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/api/v1/webhooks/gateway`,
      metadata: {
        applicationId: intent.application_id,
        candidateId: intent.candidate_id,
        purpose: intent.purpose,
        subjectId: intent.subject_id,
      },
    });
    if (response.ok) {
      const body = (await response.json()) as {
        providerIntentId?: string;
        status?: string;
        providerPaymentId?: string;
      };
      await pool.query(
        `UPDATE payment_intents
            SET provider_intent_id = COALESCE($2, provider_intent_id),
                status = CASE WHEN $3 = 'succeeded' THEN 'succeeded'
                              WHEN $3 = 'failed' THEN 'failed'
                              ELSE 'pending' END,
                updated_at = now()
          WHERE id = $1`,
        [intent.id, body.providerIntentId ?? null, body.status ?? 'pending']
      );
      if (body.status === 'succeeded') {
        await applySuccess({
          intentId: intent.id,
          providerPaymentId: body.providerPaymentId ?? `pp_${intent.id}`,
          eventId: `response:${intent.id}`,
        });
      }
    } else {
      await pool.query(
        `UPDATE payment_intents SET status = 'pending', updated_at = now() WHERE id = $1`,
        [intent.id]
      );
    }
  } catch (error) {
    logger.warn({ err: error, intentId: intent.id }, 'gateway call did not complete');
    await pool.query(
      `UPDATE payment_intents SET status = 'pending', updated_at = now() WHERE id = $1`,
      [intent.id]
    );
  }
  return (await getIntent(intent.id))!;
}

async function applySuccess(input: {
  intentId: string;
  providerPaymentId: string;
  eventId: string;
}): Promise<void> {
  await withTransaction(pool, async (client) => {
    const eventInsert = await client.query(
      `INSERT INTO payment_events (provider_event_id, intent_id, status, payload)
       VALUES ($1,$2,'succeeded',$3)
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [input.eventId, input.intentId, JSON.stringify(input)]
    );
    if (eventInsert.rowCount === 0) return;
    const intentResult = await client.query<IntentRow>(
      'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE',
      [input.intentId]
    );
    const intent = intentResult.rows[0];
    if (!intent) return;
    await client.query(
      `UPDATE payment_intents SET status = 'succeeded', updated_at = now() WHERE id = $1`,
      [intent.id]
    );

    const sameCharge = await client.query(
      `SELECT id FROM payments WHERE provider_payment_id = $1 LIMIT 1`,
      [input.providerPaymentId]
    );
    if (sameCharge.rowCount && sameCharge.rowCount > 0) return;

    const existing = await client.query(
      `SELECT id FROM payments
        WHERE application_id = $1 AND purpose = $2 AND COALESCE(subject_id, '') = COALESCE($3, '')
          AND status = 'succeeded'
        LIMIT 1`,
      [intent.application_id, intent.purpose, intent.subject_id]
    );

    if (existing.rowCount && existing.rowCount > 0) {
      const duplicateId = randomUUID();
      await client.query(
        `INSERT INTO payments
           (id, intent_id, application_id, candidate_id, purpose, subject_id, amount_paise,
            provider_payment_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'refunded')`,
        [
          duplicateId,
          intent.id,
          intent.application_id,
          intent.candidate_id,
          intent.purpose,
          intent.subject_id,
          intent.amount_paise,
          input.providerPaymentId,
        ]
      );
      const refundId = randomUUID();
      await client.query(
        `INSERT INTO refunds (id, objection_id, payment_id, candidate_id, amount_paise, status)
         VALUES ($1,$2,$3,$4,$5,'pending')
         ON CONFLICT (objection_id) DO NOTHING`,
        [refundId, `auto:${duplicateId}`, duplicateId, intent.candidate_id, intent.amount_paise]
      );
      await appendOutbox(client, 'payment', {
        type: 'payment.refunded',
        aggregateType: 'payment',
        aggregateId: duplicateId,
        payload: {
          refundId,
          paymentId: duplicateId,
          candidateId: intent.candidate_id,
          objectionId: `auto:${duplicateId}`,
          amountPaise: intent.amount_paise,
        },
      });
      logger.warn({ intentId: intent.id }, 'duplicate charge detected and queued for refund');
      return;
    }

    const paymentId = randomUUID();
    await client.query(
      `INSERT INTO payments
         (id, intent_id, application_id, candidate_id, purpose, subject_id, amount_paise,
          provider_payment_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'succeeded')`,
      [
        paymentId,
        intent.id,
        intent.application_id,
        intent.candidate_id,
        intent.purpose,
        intent.subject_id,
        intent.amount_paise,
        input.providerPaymentId,
      ]
    );
    await appendOutbox(client, 'payment', {
      type: 'payment.succeeded',
      aggregateType: 'payment',
      aggregateId: paymentId,
      payload: {
        paymentId,
        intentId: intent.id,
        applicationId: intent.application_id,
        candidateId: intent.candidate_id,
        purpose: intent.purpose,
        subjectId: intent.subject_id,
        amountPaise: intent.amount_paise,
        providerPaymentId: input.providerPaymentId,
        providerEventId: input.eventId,
      },
    });
  });
}

async function applyFailure(input: {
  intentId: string;
  eventId: string;
  reason: string;
}): Promise<void> {
  await withTransaction(pool, async (client) => {
    const eventInsert = await client.query(
      `INSERT INTO payment_events (provider_event_id, intent_id, status, payload)
       VALUES ($1,$2,'failed',$3)
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [input.eventId, input.intentId, JSON.stringify(input)]
    );
    if (eventInsert.rowCount === 0) return;
    const intentResult = await client.query<IntentRow>(
      'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE',
      [input.intentId]
    );
    const intent = intentResult.rows[0];
    if (!intent || intent.status === 'succeeded') return;
    await client.query(
      `UPDATE payment_intents SET status = 'failed', updated_at = now() WHERE id = $1`,
      [intent.id]
    );
    await appendOutbox(client, 'payment', {
      type: 'payment.failed',
      aggregateType: 'payment',
      aggregateId: intent.id,
      payload: {
        intentId: intent.id,
        applicationId: intent.application_id,
        candidateId: intent.candidate_id,
        purpose: intent.purpose,
        subjectId: intent.subject_id,
        reason: input.reason,
      },
    });
  });
}

async function refundObjection(objectionId: string): Promise<void> {
  const payment = await pool.query<{
    id: string;
    candidate_id: string;
    amount_paise: number;
  }>(
    `SELECT id, candidate_id, amount_paise FROM payments
      WHERE purpose = 'objection' AND subject_id = $1 AND status = 'succeeded'
      LIMIT 1`,
    [objectionId]
  );
  const row = payment.rows[0];
  if (!row) {
    logger.warn({ objectionId }, 'no successful objection payment to refund');
    return;
  }
  const existing = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM refunds WHERE objection_id = $1',
    [objectionId]
  );
  let refundId = existing.rows[0]?.id;
  if (!refundId) {
    refundId = randomUUID();
    await pool.query(
      `INSERT INTO refunds (id, objection_id, payment_id, candidate_id, amount_paise, status)
       VALUES ($1,$2,$3,$4,$5,'pending')`,
      [refundId, objectionId, row.id, row.candidate_id, row.amount_paise]
    );
  }
  if (existing.rows[0]?.status === 'succeeded') return;
  try {
    const response = await callGateway('/refunds', {
      refundId,
      paymentId: row.id,
      amountPaise: row.amount_paise,
      idempotencyKey: `refund:${objectionId}`,
    });
    if (!response.ok) throw new Error(`gateway refund failed: ${response.status}`);
    const body = (await response.json()) as { providerRefundId?: string; status?: string };
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE refunds SET status = 'succeeded', provider_refund_id = $2, updated_at = now()
          WHERE id = $1`,
        [refundId, body.providerRefundId ?? null]
      );
      await appendOutbox(client, 'payment', {
        type: 'payment.refunded',
        aggregateType: 'payment',
        aggregateId: row.id,
        payload: {
          refundId,
          paymentId: row.id,
          candidateId: row.candidate_id,
          objectionId,
          amountPaise: row.amount_paise,
        },
      });
    });
  } catch (error) {
    await pool.query(
      `UPDATE refunds SET status = 'pending', updated_at = now() WHERE id = $1`,
      [refundId]
    );
    throw error;
  }
}

async function reconcile(): Promise<void> {
  const pending = await pool.query<IntentRow>(
    `SELECT * FROM payment_intents
      WHERE status IN ('created','pending') AND created_at < now() - interval '2 seconds'
      ORDER BY created_at LIMIT 50`
  );
  for (const intent of pending.rows) {
    try {
      const response = await fetch(
        `${config.simulator.paymentGatewayUrl}/payments/${encodeURIComponent(intent.idempotency_key)}`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (!response.ok) continue;
      const body = (await response.json()) as {
        status?: string;
        providerPaymentId?: string;
        reason?: string;
      };
      if (body.status === 'succeeded') {
        await applySuccess({
          intentId: intent.id,
          providerPaymentId: body.providerPaymentId ?? `pp_${intent.id}`,
          eventId: `reconcile:${intent.id}:succeeded`,
        });
      } else if (body.status === 'failed') {
        await applyFailure({
          intentId: intent.id,
          eventId: `reconcile:${intent.id}:failed`,
          reason: body.reason ?? 'gateway reported failure',
        });
      }
    } catch (error) {
      logger.warn({ err: error, intentId: intent.id }, 'reconciliation failed');
    }
  }
}

const router = Router();

router.post(
  '/api/v1/payments/intents',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const { applicationId, purpose = 'exam_fee', subjectId } = req.body ?? {};
    if (!applicationId) throw badRequest('applicationId is required');
    if (!['exam_fee', 'objection'].includes(purpose)) throw badRequest('invalid purpose');
    const application = await fetch(`${serviceUrl('application')}/internal/applications/${applicationId}`, {
      headers: { 'x-internal-token': config.internalToken },
    });
    if (!application.ok) throw notFound('Application not found');
    const body = (await application.json()) as { application: { candidate_id: string } };
    if (body.application.candidate_id !== req.auth!.sub) throw notFound('Application not found');
    const intent = await createIntent({
      applicationId,
      candidateId: req.auth!.sub,
      purpose,
      subjectId,
    });
    res.status(202).json({ intent });
  })
);

router.get(
  '/api/v1/payments/:id',
  authRequired,
  asyncHandler(async (req, res) => {
    const intent = await getIntent(String(req.params.id));
    if (!intent) throw notFound('Payment not found');
    if (req.auth!.role === 'candidate' && intent.candidate_id !== req.auth!.sub) {
      throw notFound('Payment not found');
    }
    res.json({ intent });
  })
);

router.get(
  '/api/v1/me/payments',
  authRequired,
  roles('candidate'),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT id, application_id, purpose, subject_id, amount_paise, status, created_at
         FROM payment_intents WHERE candidate_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.auth!.sub]
    );
    res.json({ payments: result.rows });
  })
);

router.post(
  '/internal/intents',
  requireInternal,
  asyncHandler(async (req, res) => {
    const { applicationId, candidateId, purpose, subjectId, amountPaise } = req.body ?? {};
    if (!applicationId || !candidateId || !purpose) {
      throw badRequest('applicationId, candidateId and purpose are required');
    }
    const intent = await createIntent({
      applicationId,
      candidateId,
      purpose,
      subjectId,
      amountPaise,
    });
    res.status(202).json({ intent });
  })
);

router.get(
  '/internal/payments/by-application/:id',
  requireInternal,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT id, purpose, subject_id, amount_paise, status, created_at
         FROM payment_intents WHERE application_id = $1 ORDER BY created_at`,
      [String(req.params.id)]
    );
    res.json({ payments: result.rows });
  })
);

router.post(
  '/api/v1/admin/payments/reconcile',
  authRequired,
  roles('admin', 'finance'),
  asyncHandler(async (_req, res) => {
    await reconcile();
    res.json({ ok: true });
  })
);

router.get(
  '/internal/invariants',
  asyncHandler(async (_req, res) => {
    const duplicates = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT application_id, purpose, COALESCE(subject_id, '') AS subject
           FROM payments WHERE status = 'succeeded'
          GROUP BY application_id, purpose, COALESCE(subject_id, '') HAVING count(*) > 1
       ) x`
    );
    const refundDuplicates = await pool.query(
      `SELECT count(*)::int AS count FROM (
         SELECT objection_id FROM refunds GROUP BY objection_id HAVING count(*) > 1
       ) x`
    );
    const stuck = await pool.query(
      `SELECT count(*)::int AS count FROM payment_intents
        WHERE status IN ('created','pending') AND created_at < now() - interval '10 minutes'`
    );
    res.json({
      ok: duplicates.rows[0].count === 0 && refundDuplicates.rows[0].count === 0,
      checks: [
        { name: 'I1_no_double_charge', ok: duplicates.rows[0].count === 0, violations: duplicates.rows[0].count },
        { name: 'I1_one_refund_per_objection', ok: refundDuplicates.rows[0].count === 0, violations: refundDuplicates.rows[0].count },
        { name: 'no_stuck_payments', ok: stuck.rows[0].count === 0, violations: stuck.rows[0].count },
      ],
    });
  })
);

const app = createApp({
  name: 'payment',
  pool,
  routes: router,
  rawRoutes: [
    {
      path: '/api/v1/webhooks/gateway',
      handler: async (req, res) => {
        const raw = req.body as Buffer;
        const signature = req.header('x-gateway-signature') ?? '';
        const expected = gatewaySignature(raw);
        const valid =
          signature.length === expected.length &&
          timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
        if (!valid) {
          res.status(401).json({ error: { code: 'BAD_SIGNATURE', message: 'Invalid signature' } });
          return;
        }
        const event = JSON.parse(raw.toString('utf8')) as {
          eventId: string;
          intentId: string;
          status: string;
          providerPaymentId?: string;
          reason?: string;
        };
        if (event.status === 'succeeded') {
          await applySuccess({
            intentId: event.intentId,
            providerPaymentId: event.providerPaymentId ?? `pp_${event.intentId}`,
            eventId: event.eventId,
          });
        } else if (event.status === 'failed') {
          await applyFailure({
            intentId: event.intentId,
            eventId: event.eventId,
            reason: event.reason ?? 'gateway failure',
          });
        }
        res.json({ ok: true });
      },
    },
  ],
});
const server = startHttp(app, servicePort('payment'), 'payment');
const relay = startOutboxRelay({ pool, producer: 'payment', redisUrl: config.redisUrl });

const consumer = new EventConsumer({
  redisUrl: config.redisUrl,
  pool,
  group: 'cg:payment',
  consumer: 'payment-1',
  handlers: {
    'objection.upheld': async (event: EventEnvelope) => {
      const payload = event.payload as { objectionId: string };
      await refundObjection(payload.objectionId);
    },
  },
});
await consumer.start();

const reconcileTimer = setInterval(() => void reconcile(), 5000);
reconcileTimer.unref();

async function shutdown(): Promise<void> {
  logger.info('payment shutting down');
  clearInterval(reconcileTimer);
  await consumer.stop();
  await relay.stop();
  await server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
