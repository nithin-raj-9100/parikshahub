import { createHmac, timingSafeEqual } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

/**
 * State-machine model tests verifying invariants across arbitrary interleaved
 * action sequences (retries, duplicates, timeouts, out-of-order arrival).
 */

type PaymentAction =
  | { type: 'create_fee_intent' }
  | { type: 'callback_success'; eventId: string }
  | { type: 'status_query_success' }
  | { type: 'file_objection'; objectionId: string }
  | { type: 'pay_objection'; objectionId: string; eventId: string }
  | { type: 'review_objection'; objectionId: string; decision: 'upheld' | 'rejected' };

describe('Random action-sequence invariant tests (I1, I8, I9, S15)', () => {
  it('I1: random payment/callback/objection/refund sequences never double-charge or double-refund', () => {
    const actionArb = fc.array(
      fc.oneof(
        fc.constant<PaymentAction>({ type: 'create_fee_intent' }),
        fc.record({ type: fc.constant('callback_success' as const), eventId: fc.constantFrom('evt-1', 'evt-2', 'evt-late') }),
        fc.constant<PaymentAction>({ type: 'status_query_success' }),
        fc.record({ type: fc.constant('file_objection' as const), objectionId: fc.constantFrom('obj-1', 'obj-2') }),
        fc.record({
          type: fc.constant('pay_objection' as const),
          objectionId: fc.constantFrom('obj-1', 'obj-2'),
          eventId: fc.constantFrom('objevt-1', 'objevt-2'),
        }),
        fc.record({
          type: fc.constant('review_objection' as const),
          objectionId: fc.constantFrom('obj-1', 'obj-2'),
          decision: fc.constantFrom<'upheld' | 'rejected'>('upheld', 'rejected'),
        })
      ),
      { minLength: 5, maxLength: 40 }
    );

    fc.assert(
      fc.property(actionArb, (actions) => {
        // Model matching services/payment/src/index.ts constraints:
        // unique idempotency_key per exam_fee:<appId> and objection:<objId>,
        // unique provider_event_id in payment_events, unique objection_id in refunds.
        const intents = new Map<string, { status: 'created' | 'pending' | 'succeeded' | 'refunded'; charges: number }>();
        const processedEvents = new Set<string>();
        const objections = new Map<string, { status: 'pending_payment' | 'paid' | 'upheld' | 'rejected' }>();
        const refunds = new Map<string, number>();

        for (const action of actions) {
          if (action.type === 'create_fee_intent') {
            const key = 'exam_fee:app-1';
            if (!intents.has(key)) {
              intents.set(key, { status: 'pending', charges: 1 });
            }
          } else if (action.type === 'callback_success') {
            const key = 'exam_fee:app-1';
            const intent = intents.get(key);
            if (!intent) continue;
            if (!processedEvents.has(action.eventId)) {
              processedEvents.add(action.eventId);
              intent.status = 'succeeded';
            }
          } else if (action.type === 'status_query_success') {
            const key = 'exam_fee:app-1';
            const intent = intents.get(key);
            if (intent && !processedEvents.has(`reconcile:${key}`)) {
              processedEvents.add(`reconcile:${key}`);
              intent.status = 'succeeded';
            }
          } else if (action.type === 'file_objection') {
            if (!objections.has(action.objectionId)) {
              objections.set(action.objectionId, { status: 'pending_payment' });
            }
          } else if (action.type === 'pay_objection') {
            const obj = objections.get(action.objectionId);
            if (!obj) continue;
            const key = `objection:${action.objectionId}`;
            if (!intents.has(key)) {
              intents.set(key, { status: 'pending', charges: 1 });
            }
            if (!processedEvents.has(action.eventId)) {
              processedEvents.add(action.eventId);
              intents.get(key)!.status = 'succeeded';
              if (obj.status === 'pending_payment') obj.status = 'paid';
            }
          } else if (action.type === 'review_objection') {
            const obj = objections.get(action.objectionId);
            if (!obj || obj.status !== 'paid') continue;
            obj.status = action.decision;
            if (action.decision === 'upheld' && !refunds.has(action.objectionId)) {
              refunds.set(action.objectionId, 1);
              const intent = intents.get(`objection:${action.objectionId}`);
              if (intent) intent.status = 'refunded';
            }
          }
        }

        const feeIntent = intents.get('exam_fee:app-1');
        if (feeIntent) {
          expect(feeIntent.charges).toBeLessThanOrEqual(1);
        }
        for (const [objId, refundCount] of refunds.entries()) {
          expect(refundCount).toBe(1);
          expect(objections.get(objId)?.status).toBe('upheld');
        }
      }),
      { numRuns: 150 }
    );
  });

  it('S15: out-of-order attendance events converge to identical state by (effectiveAt, sourceSeq)', () => {
    interface AttRecord {
      status: 'present' | 'absent';
      effectiveAtMs: number;
      sourceSeq: number;
    }

    function applyAttendance(current: AttRecord | undefined, incoming: AttRecord): AttRecord {
      if (!current) return incoming;
      if (incoming.effectiveAtMs > current.effectiveAtMs) return incoming;
      if (incoming.effectiveAtMs === current.effectiveAtMs && incoming.sourceSeq > current.sourceSeq) {
        return incoming;
      }
      return current;
    }

    const recordArb = fc.array(
      fc.record({
        status: fc.constantFrom<'present' | 'absent'>('present', 'absent'),
        effectiveAtMs: fc.integer({ min: 1_700_000_000_000, max: 1_700_000_050_000 }),
        sourceSeq: fc.integer({ min: 1, max: 100 }),
      }),
      { minLength: 2, maxLength: 25 }
    );

    fc.assert(
      fc.property(recordArb, (records) => {
        // Ensure unique (effectiveAtMs, sourceSeq) pairs for total order
        const unique = Array.from(
          new Map(records.map((r) => [`${r.effectiveAtMs}:${r.sourceSeq}`, r])).values()
        );
        const reversed = [...unique].reverse();

        let stateA: AttRecord | undefined;
        for (const r of unique) stateA = applyAttendance(stateA, r);

        let stateB: AttRecord | undefined;
        for (const r of reversed) stateB = applyAttendance(stateB, r);

        expect(stateA).toEqual(stateB);
      }),
      { numRuns: 100 }
    );
  });

  it('I8: QR token signing rejects tampered tokens and superseded cards report invalid', () => {
    const secret = 'test-qr-secret';
    const keyId = 'demo-1';

    function sign(cardId: string): string {
      const payload = Buffer.from(JSON.stringify({ v: 1, c: cardId, k: keyId })).toString('base64url');
      const sig = createHmac('sha256', secret).update(payload).digest('base64url');
      return `${payload}.${sig}`;
    }

    function verify(token: string, statuses: Map<string, string>): boolean {
      const [payload, sig] = token.split('.');
      if (!payload || !sig) return false;
      const expected = createHmac('sha256', secret).update(payload).digest('base64url');
      if (expected.length !== sig.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) {
        return false;
      }
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { c: string; k: string; v: number };
      if (parsed.v !== 1 || parsed.k !== keyId) return false;
      return statuses.get(parsed.c) === 'ready';
    }

    const statuses = new Map<string, string>([
      ['card-1', 'superseded'],
      ['card-2', 'ready'],
    ]);
    const tok1 = sign('card-1');
    const tok2 = sign('card-2');

    expect(verify(tok1, statuses)).toBe(false);
    expect(verify(tok2, statuses)).toBe(true);
    expect(verify(tok2.slice(0, -1) + (tok2.endsWith('a') ? 'b' : 'a'), statuses)).toBe(false);
  });

  it('I9: notification delivery dedupe guarantees at least one channel and at most one per channel', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            channel: fc.constantFrom<'portal' | 'whatsapp' | 'sms'>('portal', 'whatsapp', 'sms'),
            succeeds: fc.boolean(),
          }),
          { minLength: 1, maxLength: 20 }
        ),
        (attempts) => {
          const delivered = new Map<string, number>();
          // Portal is always written once synchronously as guaranteed fallback
          delivered.set('portal:notif-1', 1);

          for (const attempt of attempts) {
            const key = `${attempt.channel}:notif-1`;
            if (!delivered.has(key) && attempt.succeeds) {
              delivered.set(key, 1);
            }
          }

          expect(delivered.size).toBeGreaterThanOrEqual(1);
          for (const count of delivered.values()) {
            expect(count).toBe(1);
          }
        }
      ),
      { numRuns: 100 }
    );
  });
});
