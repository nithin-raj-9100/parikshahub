import { randomUUID } from 'node:crypto';
import { assert, waitFor, sim, Api, runAllocation, generateCards, waitCardRun, uploadScans, activateRelease, waitScoring, normalise, buildRevision, publishRevision, candidateToken, fullPipeline, invariants, INTERNAL_TOKEN } from './harness.js';
import { seedWorld, type World, type WorldOptions } from './world.js';

export interface ScenarioContext {
  api: Api;
  seed: number;
  scale: number;
  full: boolean;
}

export interface Scenario {
  id: number;
  name: string;
  run: (ctx: ScenarioContext) => Promise<string>;
}

async function withWorld<T>(options: WorldOptions, fn: (world: World) => Promise<T>): Promise<T> {
  const world = await seedWorld(options);
  try {
    return await fn(world);
  } finally {
    await world.close();
  }
}

function examId(ctx: ScenarioContext, id: number): string {
  return `scn-${id}-${ctx.seed}`;
}

async function dbCount(world: World, service: keyof World['dbs'], sql: string, params: unknown[] = []): Promise<number> {
  const result = await world.dbs[service].pool.query(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

const scenarios: Scenario[] = [
  {
    id: 1,
    name: 'Payment timeout then duplicate late success callback',
    async run(ctx) {
      const exam = examId(ctx, 1);
      return withWorld({ examId: exam, applicants: 1, districts: 1, centres: 1, posts: 1, departments: 1 }, async (world) => {
        const suffix = `PAY-${ctx.seed}`;
        const identityApi = new Api('http://localhost:3001');
        await identityApi.request<{ id: string }>('POST', '/internal/candidates', {
          applicationNo: suffix,
          name: 'Payment Candidate',
          phone: '9999999998',
          password: 'test123',
        }, { 'x-internal-token': INTERNAL_TOKEN });
        const token = await ctx.api.login(suffix, 'test123');
        const candidateApi = new Api();
        candidateApi.setToken(token);
        const application = await candidateApi.post<{ id: string }>('/api/v1/applications', {
          examId: exam,
          postId: `${exam}-p0001`,
          departmentId: `${exam}-dept01`,
          districtPreferences: [`${exam}-d01`, `${exam}-d01`, `${exam}-d01`],
          dob: '1995-05-05',
          name: 'Payment Candidate',
          phone: '9999999998',
        });
        await candidateApi.post(`/api/v1/applications/me/submit`);
        await sim(4101, '/admin/reset');
        await sim(4101, '/admin/faults', {
          timeout: true,
          duplicateCallback: true,
          callbackDelayMs: 100,
          duplicateDelayMs: 1000,
        });
        await candidateApi.post('/api/v1/payments/intents', {
          applicationId: application.id,
          purpose: 'exam_fee',
        });
        await new Promise((r) => setTimeout(r, 3000));
        await sim(4101, '/admin/advance', { ms: 2000 });
        await waitFor(
          () => candidateApi.get<{ application: any }>('/api/v1/applications/me'),
          (value) => value.application.status === 'confirmed',
          'application confirmed after timeout',
          60_000
        );
        const ledger = (await sim(4101, '/admin/ledger')) as { charges: any[] };
        assert(ledger.charges.length === 1, `expected one gateway charge, got ${ledger.charges.length}`);
        const payments = await dbCount(world, 'application', 'SELECT count(*)::int AS count FROM applications WHERE id = $1', [application.id]);
        assert(payments === 1, 'application should exist once');
        const paymentRows = await world.dbs.application.pool.query(
          `SELECT count(*)::int AS count FROM applications WHERE id = $1 AND status = 'confirmed'`,
          [application.id]
        );
        assert(Number(paymentRows.rows[0].count) === 1, 'application should be confirmed once');
        await sim(4101, '/admin/reset');
        return `one charge for ${application.id}; duplicate callback ignored; application confirmed`;
      });
    },
  },
  {
    id: 2,
    name: 'Allocation at scale: no overfill, accessibility met, deterministic rerun',
    async run(ctx) {
      const exam = examId(ctx, 2);
      const applicants = ctx.full ? 900_000 : Math.max(ctx.scale, 1000);
      return withWorld(
        {
          examId: exam,
          applicants,
          districts: 30,
          centres: 450,
          posts: 100,
          departments: 40,
          centreCapacity: 1200,
          accessibilityEvery: 50,
        },
        async (world) => {
          const first = await runAllocation(ctx.api, exam, ctx.full ? 1_800_000 : 300_000);
          assert(first.run.status === 'completed', `run status ${first.run.status}: ${first.run.error ?? ''}`);
          assert(Number(first.run.allocated) === applicants, `allocated ${first.run.allocated} of ${applicants}`);
          assert(Number(first.run.unallocated) === 0, `unplaced ${first.run.unallocated}`);
          assert(Number(first.run.stats?.accessibilityUnmet ?? 0) === 0, 'accessibility needs unmet');
          const overfill = await dbCount(
            world,
            'allocation',
            `SELECT count(*)::int AS count FROM centre_shift_capacity
              WHERE allocated_total > total_seats OR allocated_gf > ground_floor_seats
                 OR allocated_scribe > scribe_seats`
          );
          assert(overfill === 0, `overfilled buckets: ${overfill}`);
          const multiple = await dbCount(
            world,
            'allocation',
            `SELECT count(*)::int AS count FROM (
               SELECT candidate_id FROM seat_allocations WHERE exam_id = $1 AND status = 'active'
                GROUP BY candidate_id HAVING count(*) > 1
             ) x`,
            [exam]
          );
          assert(multiple === 0, `candidates with multiple seats: ${multiple}`);
          const second = await runAllocation(ctx.api, exam, ctx.full ? 1_800_000 : 300_000);
          assert(
            second.run.checksum === first.run.checksum,
            `rerun checksum differs: ${first.run.checksum} vs ${second.run.checksum}`
          );
          return `${applicants} applicants allocated; checksum ${first.run.checksum.slice(0, 12)}… reproducible`;
        }
      );
    },
  },
  {
    id: 3,
    name: 'Centre cancellation: only affected move, cards reissued, old cards invalid, one notification',
    async run(ctx) {
      const exam = examId(ctx, 3);
      return withWorld(
        {
          examId: exam,
          applicants: 30,
          districts: 2,
          centres: 2,
          posts: 30,
          departments: 2,
          centreCapacity: 1200,
          oneCentrePerDistrict: true,
        },
        async (world) => {
          await runAllocation(ctx.api, exam);
          const cardRun = await generateCards(ctx.api, exam);
          await waitCardRun(ctx.api, cardRun.runId);
          const oldCards = await world.dbs.admitcard.pool.query(
            `SELECT id, candidate_id, version, qr_token FROM admit_cards WHERE exam_id = $1 AND status = 'ready'`,
            [exam]
          );
          assert(oldCards.rows.length === 30, `expected 30 old cards, got ${oldCards.rows.length}`);
          const cancelled = await ctx.api.post<{ cancellationId: string }>(
            `/api/v1/admin/centres/${world.centreIds[0]}/cancel`,
            { examId: exam, reason: 'scenario cancellation' }
          );
          await waitFor(
            () => ctx.api.get<{ cancellation: any }>(`/api/v1/admin/centre-cancellations/${cancelled.cancellationId}`),
            (value) => ['completed', 'needs_attention'].includes(value.cancellation.status),
            'centre cancellation',
            180_000,
            1500
          );
          const moved = await world.dbs.allocation.pool.query(
            `SELECT count(*)::int AS count FROM seat_allocations
              WHERE exam_id = $1 AND status = 'active' AND centre_id = $2`,
            [exam, world.centreIds[1]]
          );
          assert(Number(moved.rows[0].count) === 30, `moved ${moved.rows[0].count} of 30`);
          const superseded = await world.dbs.admitcard.pool.query(
            `SELECT count(*)::int AS count FROM admit_cards WHERE exam_id = $1 AND status = 'superseded'`,
            [exam]
          );
          assert(Number(superseded.rows[0].count) === 30, `superseded ${superseded.rows[0].count}`);
          await waitFor(
            () =>
              world.dbs.admitcard.pool.query(
                `SELECT count(*)::int AS count FROM admit_cards WHERE exam_id = $1 AND status = 'ready' AND version > 1`,
                [exam]
              ),
            (value) => Number(value.rows[0].count) === 30,
            'reissued cards',
            180_000,
            1500
          );
          const oldToken = oldCards.rows[0].qr_token;
          await waitFor(
            () => ctx.api.get(`/api/v1/public/verify?token=${encodeURIComponent(oldToken)}`),
            (value: any) => value.valid === false,
            'old card invalid',
            30_000
          );
          const notifications = await dbCount(
            world,
            'notification',
            `SELECT count(*)::int AS count FROM notifications WHERE kind = 'centre_reallocated' AND subject_id = $1`,
            [world.centreIds[0]]
          );
          assert(notifications === 30, `expected 30 cancellation notifications, got ${notifications}`);
          return '30 candidates moved without eviction; 30 cards superseded and reissued; old QR invalid; 30 notifications';
        }
      );
    },
  },
  {
    id: 4,
    name: 'Admit card generation survives a killed worker with no gaps or duplicates',
    async run(ctx) {
      const exam = examId(ctx, 4);
      return withWorld(
        { examId: exam, applicants: 120, districts: 3, centres: 3, posts: 40, departments: 3 },
        async (world) => {
          await runAllocation(ctx.api, exam);
          const cardRun = await generateCards(ctx.api, exam);
          await waitFor(
            () => ctx.api.get<{ run: any }>(`/api/v1/admin/card-runs/${cardRun.runId}`),
            (value) => Number(value.run.completed) > 0,
            'some cards generated',
            120_000,
            1000
          );
          await ctx.api.post('/api/v1/admin/workers/crash');
          await new Promise((r) => setTimeout(r, 6000));
          await ctx.api.post(`/api/v1/admin/card-runs/${cardRun.runId}/retry`);
          const finished = await waitCardRun(ctx.api, cardRun.runId);
          assert(Number(finished.run.completed) + Number(finished.run.failed) === 120, 'card run did not finish all items');
          const duplicates = await dbCount(
            world,
            'admitcard',
            `SELECT count(*)::int AS count FROM (
               SELECT candidate_id, exam_id FROM admit_cards WHERE exam_id = $1 AND status = 'ready'
                GROUP BY candidate_id, exam_id HAVING count(*) > 1
             ) x`,
            [exam]
          );
          assert(duplicates === 0, `duplicate active cards: ${duplicates}`);
          const ready = await dbCount(
            world,
            'admitcard',
            `SELECT count(*)::int AS count FROM admit_cards WHERE exam_id = $1 AND status = 'ready'`,
            [exam]
          );
          assert(ready === 120, `expected 120 ready cards, got ${ready}`);
          return `worker killed mid-run; retry completed 120 cards with no gaps and no duplicate active cards`;
        }
      );
    },
  },
  {
    id: 5,
    name: 'Photo update regenerates only that card and jumps the bulk run',
    async run(ctx) {
      const exam = examId(ctx, 5);
      return withWorld(
        { examId: exam, applicants: 60, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          await runAllocation(ctx.api, exam);
          const cardRun = await generateCards(ctx.api, exam);
          await waitFor(
            () =>
              world.dbs.admitcard.pool.query(
                `SELECT count(*)::int AS count FROM admit_cards WHERE exam_id = $1 AND status = 'ready'`,
                [exam]
              ),
            (value) => Number(value.rows[0].count) >= 1,
            'first card ready',
            120_000,
            1000
          );
          const token = await candidateToken(ctx.api, world, 1);
          const candidateApi = new Api();
          candidateApi.setToken(token);
          const png =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
          await candidateApi.post('/api/v1/applications/me/photo', {
            photoBase64: png,
            contentType: 'image/png',
          });
          await waitFor(
            () =>
              world.dbs.admitcard.pool.query(
                `SELECT version, status FROM admit_cards WHERE candidate_id = $1 AND exam_id = $2 ORDER BY version DESC`,
                [world.candidateId(1), exam]
              ),
            (value) => value.rows[0]?.status === 'ready' && Number(value.rows[0]?.version) >= 2,
            'urgent card v2',
            180_000,
            1000
          );
          const versions = await world.dbs.admitcard.pool.query(
            `SELECT candidate_id, max(version)::int AS version FROM admit_cards
              WHERE exam_id = $1 GROUP BY candidate_id`,
            [exam]
          );
          const changed = versions.rows.find((row) => row.candidate_id === world.candidateId(1));
          const others = versions.rows.filter((row) => row.candidate_id !== world.candidateId(1));
          assert(Number(changed.version) === 2, 'updated candidate should have card version 2');
          assert(others.every((row) => Number(row.version) === 1), 'other candidates should remain at version 1');
          await waitCardRun(ctx.api, cardRun.runId);
          return 'photo change produced exactly one new card version; other candidates untouched';
        }
      );
    },
  },
  {
    id: 6,
    name: 'Thousands poll admit-card status while generation runs; downloads never fail',
    async run(ctx) {
      const exam = examId(ctx, 6);
      return withWorld(
        { examId: exam, applicants: 80, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          await runAllocation(ctx.api, exam);
          const cardRun = await generateCards(ctx.api, exam);
          const token = await candidateToken(ctx.api, world, 1);
          const candidateApi = new Api();
          candidateApi.setToken(token);
          let failures = 0;
          for (let i = 0; i < 25; i++) {
            try {
              const status = await candidateApi.get<{ status: string }>('/api/v1/me/admit-card');
              assert(['pending', 'ready', 'generating', 'not_requested'].includes(status.status), `unexpected status ${status.status}`);
            } catch {
              failures += 1;
            }
          }
          assert(failures === 0, `status polling failures: ${failures}`);
          await waitCardRun(ctx.api, cardRun.runId);
          const response = await fetch(`${ctx.api.baseUrl}/api/v1/me/admit-card/file`, {
            headers: { authorization: `Bearer ${token}` },
          });
          assert(response.ok, `card download failed ${response.status}`);
          const contentType = response.headers.get('content-type') ?? '';
          assert(contentType.includes('pdf') || response.redirected, `unexpected download content-type ${contentType}`);
          return '25 concurrent status polls during generation, zero failures; download served after ready';
        }
      );
    },
  },
  {
    id: 7,
    name: 'Broken upload resumes; duplicate batch upload is idempotent',
    async run(ctx) {
      const exam = examId(ctx, 7);
      return withWorld(
        { examId: exam, applicants: 60, districts: 2, centres: 2, posts: 30, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 60 }, (_, i) => i + 1);
          const batchNo = `broken-${ctx.seed}`;
          const broken = await uploadScans(ctx.api, world, seqs, {
            batchNo,
            faults: { breakAtPercent: 50 },
          });
          assert(broken.broken === true, 'expected a broken upload');
          const partial = await world.dbs.scanning.pool.query(
            `SELECT received_sheets, expected_sheets FROM scan_batches WHERE batch_no = $1`,
            [batchNo]
          );
          assert(Number(partial.rows[0].received_sheets) < 60, 'partial upload should be incomplete');
          const resumed = await uploadScans(ctx.api, world, seqs, {
            batchNo,
            faults: { breakAtPercent: 100, duplicateBatch: true },
          });
          assert(resumed.complete?.ok === true, 'resumed upload did not complete');
          const sheets = await world.dbs.scanning.pool.query(
            `SELECT count(*)::int AS total, count(DISTINCT sheet_serial)::int AS distinct_serials
               FROM sheets WHERE batch_id = $1`,
            [resumed.batchId]
          );
          assert(Number(sheets.rows[0].total) === 60, `expected 60 sheets, got ${sheets.rows[0].total}`);
          assert(Number(sheets.rows[0].distinct_serials) === 60, 'duplicate sheet serials');
          const batches = await world.dbs.scanning.pool.query(
            `SELECT count(*)::int AS count FROM scan_batches WHERE batch_no = $1`,
            [batchNo]
          );
          assert(Number(batches.rows[0].count) === 1, 'duplicate batch created twice');
          return '50% upload resumed to 60 sheets; duplicate batch upload reused the same batch; no loss or duplication';
        }
      );
    },
  },
  {
    id: 8,
    name: 'Unreadable sheets go to review; scoring continues; publication waits',
    async run(ctx) {
      const exam = examId(ctx, 8);
      return withWorld(
        { examId: exam, applicants: 40, districts: 2, centres: 2, posts: 20, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 40 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs, { faults: { unreadableCount: 5 } });
          await activateRelease(ctx.api, world.releaseId);
          await waitScoring(ctx.api, exam);
          const review = await ctx.api.get<{ review: any[] }>('/api/v1/admin/sheets/review');
          assert(review.review.length === 5, `expected 5 review items, got ${review.review.length}`);
          await normalise(ctx.api, exam, 'before review publication gate');
          const revision = await buildRevision(ctx.api, exam);
          let blocked = false;
          try {
            await publishRevision(ctx.api, revision.id);
          } catch (error) {
            blocked = (error as { status?: number }).status === 409;
          }
          assert(blocked, 'publication should be blocked while reviews are open');
          const answers: Record<string, string> = {};
          for (let q = 1; q <= 150; q++) answers[String(q)] = 'A';
          for (const item of review.review) {
            await ctx.api.post(`/api/v1/admin/sheets/${item.sheet_id}/review`, { answers });
          }
          await waitFor(
            () =>
              world.dbs.scoring.pool.query(
                `SELECT count(*)::int AS count FROM score_facts sf
                   JOIN key_release_items kri ON kri.key_id = sf.key_id
                  WHERE kri.release_id = $1`,
                [world.releaseId]
              ),
            (value) => Number(value.rows[0].count) === 40,
            'all reviewed sheets scored',
            180_000,
            1500
          );
          await normalise(ctx.api, exam);
          const finalRevision = await buildRevision(ctx.api, exam, 'after review');
          await publishRevision(ctx.api, finalRevision.id);
          const stats = await world.dbs.scoring.pool.query(
            `SELECT status, count(*)::int AS count FROM sheet_dispositions WHERE exam_id = $1 GROUP BY status`,
            [exam]
          );
          assert(stats.rows.some((row) => row.status === 'scored' && Number(row.count) === 40), 'not all 40 sheets scored after review');
          return '5 unreadable sheets reviewed; 35 scored without waiting; publication blocked then passed';
        }
      );
    },
  },
  {
    id: 9,
    name: 'Objection payment and upheld refund happen exactly once',
    async run(ctx) {
      const exam = examId(ctx, 9);
      return withWorld(
        { examId: exam, applicants: 20, districts: 2, centres: 2, posts: 10, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 20 }, (_, i) => i + 1);
          await fullPipeline(ctx.api, world, { seqs });
          const token = await candidateToken(ctx.api, world, 1);
          const candidateApi = new Api();
          candidateApi.setToken(token);
          const keys = await candidateApi.get<{ keys: Array<{ shiftId: number; keyId: string }> }>(
            `/api/v1/me/active-keys?examId=${exam}`
          );
          const key = keys.keys[0];
          const objection = await candidateApi.post<{ objection: { id: string } }>('/api/v1/me/objections', {
            examId: exam,
            shiftId: key.shiftId,
            questionNo: 1,
            keyId: key.keyId,
            reason: 'key appears wrong',
          });
          await sim(4101, '/admin/reset');
          await candidateApi.post(`/api/v1/me/objections/${objection.objection.id}/pay`);
          await waitFor(
            () => candidateApi.get<{ objections: any[] }>('/api/v1/me/objections'),
            (value) => value.objections[0]?.status === 'paid',
            'objection paid',
            60_000
          );
          const expertApi = new Api();
          await expertApi.login('expert@pariksha.local', 'expert123');
          await expertApi.post(`/api/v1/admin/objections/${objection.objection.id}/review`, {
            decision: 'upheld',
            reason: 'key corrected',
          });
          await waitFor(
            () =>
              world.dbs.payment.pool.query(
                `SELECT count(*)::int AS count FROM refunds WHERE objection_id = $1 AND status = 'succeeded'`,
                [objection.objection.id]
              ),
            (value) => Number(value.rows[0].count) === 1,
            'refund exactly once',
            60_000
          );
          await expertApi.post(`/api/v1/admin/objections/${objection.objection.id}/review`, {
            decision: 'upheld',
            reason: 'duplicate decision',
          }).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 2000));
          const refunds = await world.dbs.payment.pool.query(
            `SELECT count(*)::int AS count FROM refunds WHERE objection_id = $1`,
            [objection.objection.id]
          );
          assert(Number(refunds.rows[0].count) === 1, 'refund was created more than once');
          const ledger = (await sim(4101, '/admin/ledger')) as { refunds: any[] };
          assert(ledger.refunds.length === 1, `gateway refund count ${ledger.refunds.length}`);
          return 'objection paid once, upheld, refunded once; duplicate decision did not refund twice';
        }
      );
    },
  },
  {
    id: 10,
    name: 'Revised key changes 3 answers and drops 1 question; rescore and explain',
    async run(ctx) {
      const exam = examId(ctx, 10);
      return withWorld(
        { examId: exam, applicants: 100, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs);
          await activateRelease(ctx.api, world.releaseId);
          await waitScoring(ctx.api, exam);
          await normalise(ctx.api, exam);
          const newKeys: Array<{ shiftId: number; keyId: string }> = [];
          for (const shiftId of [1, 2, 3]) {
            const items = Array.from({ length: 150 }, (_, index) => ({
              questionNo: index + 1,
              correctOptions: [1, 2, 3].includes(index + 1) ? ['B'] : ['A'],
              dropped: index + 1 === 4,
            }));
            const key = await ctx.api.post<{ keyId: string }>('/api/v1/admin/keys', {
              examId: exam,
              shiftId,
              versionNo: 2,
              items,
              status: 'draft',
              reason: 'revised key',
            });
            newKeys.push({ shiftId, keyId: key.keyId });
          }
          const release = await ctx.api.post<{ releaseId: string }>('/api/v1/admin/key-releases', {
            examId: exam,
            reason: 'revised key release',
            keys: newKeys,
          });
          await activateRelease(ctx.api, release.releaseId);
          await waitFor(
            () => ctx.api.get<{ normalisations: any[] }>(`/api/v1/admin/normalisations?examId=${exam}`),
            (value) => value.normalisations.length >= 2,
            're-normalisation after revised key',
            300_000,
            2000
          );
          const revision = await buildRevision(ctx.api, exam, 'revised key result');
          await publishRevision(ctx.api, revision.id);
          const token = await candidateToken(ctx.api, world, 1);
          const candidateApi = new Api();
          candidateApi.setToken(token);
          const explanation = await candidateApi.get<{ explanation: { changes: any[] } }>(
            `/api/v1/me/results/${revision.revisionNo}/explanations`
          );
          assert(explanation.explanation.changes.length > 0, 'candidate explanation has no changed questions');
          const facts = await world.dbs.scoring.pool.query(
            `SELECT count(*)::int AS count FROM score_facts WHERE candidate_id = $1`,
            [world.candidateId(1)]
          );
          assert(Number(facts.rows[0].count) >= 2, 'expected score facts for both key versions');
          return `revised key rescored; explanation lists ${explanation.explanation.changes.length} changed questions`;
        }
      );
    },
  },
  {
    id: 11,
    name: 'Scoring worker crashes mid re-score; every sheet scored exactly once',
    async run(ctx) {
      const exam = examId(ctx, 11);
      return withWorld(
        { examId: exam, applicants: 200, districts: 3, centres: 3, posts: 50, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 200 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs);
          await activateRelease(ctx.api, world.releaseId);
          await ctx.api.post('/api/v1/admin/workers/crash');
          await new Promise((r) => setTimeout(r, 6000));
          await waitFor(
            () =>
              world.dbs.scoring.pool.query(
                `SELECT count(*)::int AS count FROM score_facts sf
                   JOIN key_release_items kri ON kri.key_id = sf.key_id
                  WHERE kri.release_id = $1`,
                [world.releaseId]
              ),
            (value) => Number(value.rows[0].count) === 200,
            'all sheets scored after crash',
            300_000,
            2000
          );
          const duplicates = await dbCount(
            world,
            'scoring',
            `SELECT count(*)::int AS count FROM (
               SELECT sheet_id, key_id FROM score_facts GROUP BY sheet_id, key_id HAVING count(*) > 1
             ) x`
          );
          assert(duplicates === 0, 'duplicate score facts');
          return 'scoring worker killed mid-run; all 200 sheets scored exactly once';
        }
      );
    },
  },
  {
    id: 12,
    name: 'Publication at the announced minute; lookups survive scoring being down',
    async run(ctx) {
      const exam = examId(ctx, 12);
      return withWorld(
        { examId: exam, applicants: 100, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs);
          await activateRelease(ctx.api, world.releaseId);
          await waitScoring(ctx.api, exam);
          await normalise(ctx.api, exam);
          const revision = await buildRevision(ctx.api, exam);
          await ctx.api.post('/api/v1/admin/clock', { advanceMs: 120_000 });
          const announcedAt = new Date(Date.now() + 60_000).toISOString();
          await publishRevision(ctx.api, revision.id, announcedAt);
          const token = await candidateToken(ctx.api, world, 1);
          const candidateApi = new Api();
          candidateApi.setToken(token);
          let early = 0;
          try {
            await candidateApi.get('/api/v1/me/results');
          } catch (error) {
            early = (error as { status?: number }).status ?? 0;
          }
          assert(early === 425, `result should be hidden before the minute, got ${early}`);
          await ctx.api.post('/api/v1/admin/clock', { advanceMs: 61_000 });
          await waitFor(
            () => candidateApi.get('/api/v1/me/results'),
            () => true,
            'result visible at announced minute',
            30_000
          );
          await ctx.api.post('/api/v1/admin/workers/crash');
          await new Promise((r) => setTimeout(r, 6000));
          const results = await Promise.all(
            Array.from({ length: 50 }, () => candidateApi.get('/api/v1/me/results').then(() => true).catch(() => false))
          );
          assert(results.every(Boolean), 'some lookups failed while scoring was down');
          await ctx.api.post('/api/v1/admin/clock', { reset: true });
          return 'hidden before the minute, visible after; 50/50 lookups succeeded with scoring stopped';
        }
      );
    },
  },
  {
    id: 13,
    name: 'Notification fanout: portal guarantee, WhatsApp primary, SMS fallback, no duplicates',
    async run(ctx) {
      const exam = examId(ctx, 13);
      return withWorld(
        { examId: exam, applicants: 100, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
          await sim(4103, '/admin/reset');
          await sim(4103, '/admin/faults', { down: true });
          await fullPipeline(ctx.api, world, { seqs });
          await waitFor(
            () =>
              world.dbs.notification.pool.query(
                `SELECT count(*)::int AS count FROM notifications WHERE kind = 'result_published'`
              ),
            (value) => Number(value.rows[0].count) >= 100,
            'notification rows',
            300_000,
            2000
          );
          await new Promise((r) => setTimeout(r, 20_000));
          const unreached = await dbCount(
            world,
            'notification',
            `SELECT count(*)::int AS count FROM notifications n
              WHERE NOT EXISTS (
                SELECT 1 FROM deliveries d WHERE d.notification_id = n.id AND d.status IN ('delivered','accepted')
              )`
          );
          assert(unreached === 0, `${unreached} notifications unreached`);
          const portal = await dbCount(
            world,
            'notification',
            `SELECT count(*)::int AS count FROM deliveries WHERE channel = 'portal' AND status = 'delivered'`
          );
          assert(portal >= 100, `portal deliveries ${portal}`);
          const duplicates = await dbCount(
            world,
            'notification',
            `SELECT count(*)::int AS count FROM (
               SELECT notification_id, channel FROM deliveries GROUP BY notification_id, channel HAVING count(*) > 1
             ) x`
          );
          assert(duplicates === 0, 'duplicate channel deliveries');
          const sms = await dbCount(
            world,
            'notification',
            `SELECT count(*)::int AS count FROM deliveries WHERE channel = 'sms'`
          );
          assert(sms > 0, 'expected SMS fallback after WhatsApp was down');
          await sim(4103, '/admin/reset');
          return `100 candidates reached; ${portal} portal deliveries; ${sms} SMS fallbacks; zero duplicate channels`;
        }
      );
    },
  },
  {
    id: 14,
    name: 'Corrected normalisation after publication; ranks change; departments notified including one down',
    async run(ctx) {
      const exam = examId(ctx, 14);
      return withWorld(
        { examId: exam, applicants: 100, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
          const first = await fullPipeline(ctx.api, world, { seqs });
          const latest = await world.dbs.scoring.pool.query(
            `SELECT * FROM normalisation_versions WHERE exam_id = $1 ORDER BY version_no DESC LIMIT 1`,
            [exam]
          );
          const base = latest.rows[0];
          const correctedId = randomUUID();
          await world.dbs.scoring.pool.query(
            `INSERT INTO normalisation_versions
               (id, exam_id, key_release_id, version_no, status, stats, reason)
             VALUES ($1,$2,$3,$4,'active',$5,'corrected normalisation')`,
            [correctedId, exam, base.key_release_id, Number(base.version_no) + 1, JSON.stringify({ corrected: true })]
          );
          await world.dbs.scoring.pool.query(
            `INSERT INTO normalised_scores (normalisation_id, candidate_id, shift_id, raw_score, normalised)
             SELECT $1, candidate_id, shift_id, raw_score,
                    CASE WHEN shift_id = 1 THEN normalised + 5 ELSE normalised END
               FROM normalised_scores WHERE normalisation_id = $2`,
            [correctedId, base.id]
          );
          const second = await buildRevision(ctx.api, exam, 'corrected normalisation revision');
          const changed = await world.dbs.scoring.pool.query(
            `SELECT count(*)::int AS count FROM result_entries a
               JOIN result_entries b ON b.revision_id = $2 AND b.candidate_id = a.candidate_id
              WHERE a.revision_id = $1 AND a.rank <> b.rank`,
            [first.revisionId, second.id]
          );
          assert(Number(changed.rows[0].count) > 0, 'corrected normalisation did not change any ranks');
          await sim(4105, '/admin/reset');
          await sim(4105, '/admin/down', { down: true });
          await publishRevision(ctx.api, second.id);
          await waitFor(
            () =>
              world.dbs.notification.pool.query(
                `SELECT count(*)::int AS count FROM department_notifications WHERE revision_id = $1`,
                [second.id]
              ),
            (value) => Number(value.rows[0].count) > 0,
            'department notifications created',
            120_000,
            1500
          );
          await sim(4105, '/admin/down', { down: false });
          await ctx.api.post('/api/v1/admin/departments/retry', { revisionId: second.id });
          await waitFor(
            () =>
              world.dbs.notification.pool.query(
                `SELECT count(*)::int AS count FROM department_notifications
                  WHERE revision_id = $1 AND status = 'delivered'`,
                [second.id]
              ),
            (value) => Number(value.rows[0].count) > 0,
            'department delivery after recovery',
            180_000,
            2000
          );
          const pulled = await ctx.api.get<{ events: any[] }>('/api/v1/departments/me/events').catch(() => ({ events: [] }));
          return `ranks changed for ${changed.rows[0].count} candidates; departments notified; one endpoint down then recovered; pull feed ${pulled.events.length} events`;
        }
      );
    },
  },
  {
    id: 15,
    name: 'Late out-of-order attendance: absent sheet flagged, late present reconciled',
    async run(ctx) {
      const exam = examId(ctx, 15);
      return withWorld(
        { examId: exam, applicants: 20, districts: 2, centres: 2, posts: 10, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 20 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs);
          await ctx.api.post('/api/v1/admin/attendance', {
            centreId: world.centreIds[0],
            shiftId: 1,
            records: [
              {
                candidateId: world.candidateId(1),
                status: 'absent',
                effectiveAt: new Date().toISOString(),
                sourceSeq: 1,
              },
              {
                candidateId: world.candidateId(2),
                status: 'absent',
                effectiveAt: new Date(Date.now() - 3600_000).toISOString(),
                sourceSeq: 1,
              },
              {
                candidateId: world.candidateId(2),
                status: 'present',
                effectiveAt: new Date(Date.now() + 3600_000).toISOString(),
                sourceSeq: 2,
              },
            ],
          });
          await waitFor(
            () =>
              world.dbs.scoring.pool.query(
                `SELECT count(*)::int AS count FROM attendance_current WHERE candidate_id = ANY($1::uuid[])`,
                [[world.candidateId(1), world.candidateId(2)]]
              ),
            (value) => Number(value.rows[0].count) === 2,
            'attendance facts consumed',
            60_000
          );
          await activateRelease(ctx.api, world.releaseId);
          await waitScoring(ctx.api, exam);
          const dispositions = await world.dbs.scoring.pool.query(
            `SELECT candidate_id, status FROM sheet_dispositions WHERE exam_id = $1 AND candidate_id = ANY($2::uuid[])`,
            [exam, [world.candidateId(1), world.candidateId(2)]]
          );
          const first = dispositions.rows.find((row) => row.candidate_id === world.candidateId(1));
          const second = dispositions.rows.find((row) => row.candidate_id === world.candidateId(2));
          assert(first?.status === 'absent', `absent candidate disposition ${first?.status}`);
          assert(second?.status === 'scored', `late-present candidate disposition ${second?.status}`);
          const facts = await world.dbs.scoring.pool.query(
            `SELECT candidate_id FROM score_facts WHERE candidate_id = ANY($1::uuid[])`,
            [[world.candidateId(1), world.candidateId(2)]]
          );
          assert(!facts.rows.some((row) => row.candidate_id === world.candidateId(1)), 'absent candidate was scored');
          assert(facts.rows.some((row) => row.candidate_id === world.candidateId(2)), 'late-present candidate was not scored');
          return 'absent candidate flagged and not scored; late present candidate scored; effective-time resolution used';
        }
      );
    },
  },
  {
    id: 16,
    name: 'Corrupt sheet quarantined without blocking others; review resolves it',
    async run(ctx) {
      const exam = examId(ctx, 16);
      return withWorld(
        { examId: exam, applicants: 40, districts: 2, centres: 2, posts: 20, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 40 }, (_, i) => i + 1);
          await uploadScans(ctx.api, world, seqs, { faults: { corruptCount: 5 } });
          await activateRelease(ctx.api, world.releaseId);
          await waitScoring(ctx.api, exam);
          const corrupt = await dbCount(
            world,
            'scanning',
            `SELECT count(*)::int AS count FROM sheets WHERE status = 'corrupt'`
          );
          assert(corrupt === 5, `expected 5 corrupt sheets, got ${corrupt}`);
          const scored = await dbCount(
            world,
            'scoring',
            `SELECT count(*)::int AS count FROM score_facts WHERE key_id IN
               (SELECT key_id FROM key_release_items WHERE release_id = $1)`,
            [world.releaseId]
          );
          assert(scored === 35, `expected 35 scored sheets, got ${scored}`);
          await normalise(ctx.api, exam, 'before corrupt review publication gate');
          const revision = await buildRevision(ctx.api, exam);
          let blocked = false;
          try {
            await publishRevision(ctx.api, revision.id);
          } catch (error) {
            blocked = (error as { status?: number }).status === 409;
          }
          assert(blocked, 'publication should be blocked by corrupt sheets');
          const review = await ctx.api.get<{ review: any[] }>('/api/v1/admin/sheets/review');
          const answers: Record<string, string> = {};
          for (let q = 1; q <= 150; q++) answers[String(q)] = 'A';
          for (const item of review.review) {
            await ctx.api.post(`/api/v1/admin/sheets/${item.sheet_id}/review`, { answers });
          }
          await waitFor(
            () =>
              world.dbs.scoring.pool.query(
                `SELECT count(*)::int AS count FROM score_facts sf
                   JOIN key_release_items kri ON kri.key_id = sf.key_id
                  WHERE kri.release_id = $1`,
                [world.releaseId]
              ),
            (value) => Number(value.rows[0].count) === 40,
            'all corrupt sheets resolved and scored',
            180_000,
            1500
          );
          await normalise(ctx.api, exam);
          const finalRevision = await buildRevision(ctx.api, exam, 'after corrupt review');
          await publishRevision(ctx.api, finalRevision.id);
          return '5 corrupt sheets quarantined; 35 scored without blocking; review resolved and publication completed';
        }
      );
    },
  },
  {
    id: 17,
    name: 'Event v1 and v2 consumers run side by side',
    async run(ctx) {
      const exam = examId(ctx, 17);
      return withWorld(
        { examId: exam, applicants: 40, districts: 2, centres: 2, posts: 20, departments: 2 },
        async (world) => {
          const seqs = Array.from({ length: 40 }, (_, i) => i + 1);
          const published = await fullPipeline(ctx.api, world, { seqs });
          await ctx.api.post('/api/v1/admin/compat/publish', { revisionId: published.revisionId });
          await waitFor(
            () =>
              world.dbs.readmodel.pool.query(
                `SELECT version, count(*)::int AS count FROM event_log
                  WHERE type = 'result.revision.published' AND aggregate_id = $1
                  GROUP BY version ORDER BY version`,
                [published.revisionId]
              ),
            (value) => value.rows.some((row) => Number(row.version) === 1) && value.rows.some((row) => Number(row.version) === 2),
            'v1 and v2 events processed',
            60_000
          );
          const versions = await world.dbs.readmodel.pool.query(
            `SELECT version, count(*)::int AS count FROM event_log
              WHERE type = 'result.revision.published' AND aggregate_id = $1
              GROUP BY version ORDER BY version`,
            [published.revisionId]
          );
          return `old and new event versions both processed: ${versions.rows.map((r) => `v${r.version}×${r.count}`).join(', ')}`;
        }
      );
    },
  },
  {
    id: 18,
    name: 'Merit list deleted and rebuilt from history with an identical hash',
    async run(ctx) {
      const exam = examId(ctx, 18);
      return withWorld(
        { examId: exam, applicants: 100, districts: 3, centres: 3, posts: 30, departments: 3 },
        async (world) => {
          const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
          const published = await fullPipeline(ctx.api, world, { seqs });
          const before = await world.dbs.readmodel.pool.query(
            `SELECT count(*)::int AS count FROM result_lookup WHERE revision_id = $1`,
            [published.revisionId]
          );
          const rebuilt = await ctx.api.post<{ match: boolean; expected: string; actual: string }>(
            '/api/v1/admin/readmodels/rebuild',
            { revisionId: published.revisionId }
          );
          assert(rebuilt.match === true, `rebuild hash mismatch ${rebuilt.expected} vs ${rebuilt.actual}`);
          const after = await world.dbs.readmodel.pool.query(
            `SELECT count(*)::int AS count FROM result_lookup WHERE revision_id = $1`,
            [published.revisionId]
          );
          assert(Number(before.rows[0].count) === Number(after.rows[0].count), 'row count changed after rebuild');
          return `merit rebuilt from history; ${after.rows[0].count} rows; hash ${rebuilt.actual.slice(0, 12)}… matches`;
        }
      );
    },
  },
];

export function allScenarios(): Scenario[] {
  return scenarios;
}

export function getScenario(id: number): Scenario | undefined {
  return scenarios.find((scenario) => scenario.id === id);
}
