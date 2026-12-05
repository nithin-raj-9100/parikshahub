import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  allocate,
  type Accessibility,
  type CandidateInput,
  type CapacityInput,
} from '../../services/allocation/src/allocator.js';

function shuffle<T>(items: T[], rngOrder: number[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.abs(rngOrder[i % rngOrder.length] ?? 0) % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

describe('Allocator invariants (I2 & I3)', () => {
  it('places scribe and ground_floor candidates before general without overfilling', () => {
    const capacities: CapacityInput[] = [
      { centreId: 'c1', districtId: 'd1', shiftId: 1, totalSeats: 3, groundFloorSeats: 2, scribeSeats: 1 },
    ];
    const candidates: CandidateInput[] = [
      {
        candidateId: 'cand-general-early',
        applicationId: 'app-1',
        applicationNo: 'APP-1',
        submittedAtUs: 100,
        accessibility: 'none',
        scribe: false,
        preferences: ['d1'],
      },
      {
        candidateId: 'cand-gf-late',
        applicationId: 'app-2',
        applicationNo: 'APP-2',
        submittedAtUs: 200,
        accessibility: 'ground_floor',
        scribe: false,
        preferences: ['d1'],
      },
      {
        candidateId: 'cand-scribe-latest',
        applicationId: 'app-3',
        applicationNo: 'APP-3',
        submittedAtUs: 300,
        accessibility: 'scribe',
        scribe: true,
        preferences: ['d1'],
      },
    ];

    const result = allocate(candidates, capacities);
    expect(result.stats.allocated).toBe(3);
    expect(result.stats.unplaced).toBe(0);
    expect(result.stats.accessibilityUnmet).toBe(0);
    const byId = new Map(result.assignments.map((a) => [a.candidateId, a]));
    expect(byId.get('cand-scribe-latest')?.seatType).toBe('scribe');
    expect(byId.get('cand-gf-late')?.seatType).toBe('ground_floor');
    expect(byId.get('cand-general-early')?.seatType).toBe('general');
  });

  it('falls back to any district when preferences are exhausted', () => {
    const capacities: CapacityInput[] = [
      { centreId: 'c1', districtId: 'd1', shiftId: 1, totalSeats: 1, groundFloorSeats: 0, scribeSeats: 0 },
      { centreId: 'c2', districtId: 'd2', shiftId: 1, totalSeats: 1, groundFloorSeats: 0, scribeSeats: 0 },
    ];
    const candidates: CandidateInput[] = [
      {
        candidateId: 'cand-1',
        applicationId: 'app-1',
        applicationNo: 'APP-1',
        submittedAtUs: 100,
        accessibility: 'none',
        scribe: false,
        preferences: ['d1'],
      },
      {
        candidateId: 'cand-2',
        applicationId: 'app-2',
        applicationNo: 'APP-2',
        submittedAtUs: 200,
        accessibility: 'none',
        scribe: false,
        preferences: ['d1'],
      },
    ];

    const result = allocate(candidates, capacities);
    expect(result.stats.allocated).toBe(2);
    expect(result.stats.outOfPreference).toBe(1);
    const second = result.assignments.find((a) => a.candidateId === 'cand-2');
    expect(second?.districtId).toBe('d2');
    expect(second?.outOfPreference).toBe(true);
  });

  it('property: never overfills any seat bucket and is permutation-deterministic across random inputs', () => {
    const districtPool = ['d1', 'd2', 'd3', 'd4', 'd5'];

    const capArb = fc
      .integer({ min: 1, max: 12 })
      .chain((count) =>
        fc.array(
          fc.record({
            districtId: fc.constantFrom(...districtPool),
            shiftId: fc.constantFrom(1, 2, 3),
            totalSeats: fc.integer({ min: 1, max: 25 }),
            gfFrac: fc.integer({ min: 0, max: 100 }),
            scribeFrac: fc.integer({ min: 0, max: 100 }),
          }),
          { minLength: count, maxLength: count }
        )
      )
      .map((rows) => {
        const seen = new Set<string>();
        const caps: CapacityInput[] = [];
        rows.forEach((r, idx) => {
          const centreId = `c-${idx + 1}`;
          const key = `${centreId}:${r.shiftId}`;
          if (seen.has(key)) return;
          seen.add(key);
          const groundFloorSeats = Math.floor((r.totalSeats * r.gfFrac) / 100);
          const scribeSeats = Math.floor((groundFloorSeats * r.scribeFrac) / 100);
          caps.push({
            centreId,
            districtId: r.districtId,
            shiftId: r.shiftId,
            totalSeats: r.totalSeats,
            groundFloorSeats,
            scribeSeats,
          });
        });
        return caps;
      });

    const candArb = fc.array(
      fc.record({
        submittedAtUs: fc.integer({ min: 1, max: 1_000_000 }),
        accessibility: fc.constantFrom<Accessibility>('none', 'ground_floor', 'scribe'),
        pref1: fc.constantFrom(...districtPool),
        pref2: fc.constantFrom(...districtPool),
        pref3: fc.constantFrom(...districtPool),
      }),
      { minLength: 1, maxLength: 80 }
    ).map((rows) =>
      rows.map((r, i) => ({
        candidateId: `cand-${String(i + 1).padStart(4, '0')}`,
        applicationId: `app-${String(i + 1).padStart(4, '0')}`,
        applicationNo: `APP-${String(i + 1).padStart(4, '0')}`,
        submittedAtUs: r.submittedAtUs,
        accessibility: r.accessibility,
        scribe: r.accessibility === 'scribe',
        preferences: [r.pref1, r.pref2, r.pref3],
      }))
    );

    fc.assert(
      fc.property(capArb, candArb, fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 5, maxLength: 20 }), (capacities, candidates, perm) => {
        const run1 = allocate(candidates, capacities);
        const run2 = allocate(shuffle(candidates, perm), shuffle(capacities, perm));

        // I3: deterministic across reruns & input permutations
        expect(run1.checksum).toBe(run2.checksum);
        expect(run1.inputHash).toBe(run2.inputHash);

        // I3: partition invariant & max 1 seat per candidate
        expect(run1.assignments.length + run1.unplaced.length).toBe(candidates.length);
        const assignedIds = new Set(run1.assignments.map((a) => a.candidateId));
        expect(assignedIds.size).toBe(run1.assignments.length);

        // I2: no centre+shift overfill on total, ground_floor, or scribe seats
        const capByKey = new Map(capacities.map((c) => [`${c.centreId}:${c.shiftId}`, c]));
        const usage = new Map<string, { total: number; gf: number; scribe: number }>();
        const candById = new Map(candidates.map((c) => [c.candidateId, c]));

        for (const a of run1.assignments) {
          const key = `${a.centreId}:${a.shiftId}`;
          const u = usage.get(key) ?? { total: 0, gf: 0, scribe: 0 };
          u.total += 1;
          if (a.seatType === 'ground_floor') u.gf += 1;
          if (a.seatType === 'scribe') {
            u.gf += 1;
            u.scribe += 1;
          }
          usage.set(key, u);

          const cand = candById.get(a.candidateId)!;
          if (cand.accessibility === 'scribe' || cand.scribe) {
            expect(a.seatType).toBe('scribe');
          } else if (cand.accessibility === 'ground_floor') {
            expect(a.seatType).toBe('ground_floor');
          }
        }

        for (const [key, u] of usage.entries()) {
          const cap = capByKey.get(key)!;
          expect(u.total).toBeLessThanOrEqual(cap.totalSeats);
          expect(u.gf).toBeLessThanOrEqual(cap.groundFloorSeats);
          expect(u.scribe).toBeLessThanOrEqual(cap.scribeSeats);
        }
      }),
      { numRuns: 100 }
    );
  });
});
