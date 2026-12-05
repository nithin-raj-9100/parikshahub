import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { scoreAnswers, type KeyItem } from '../../services/scoring/src/score.js';

function normaliseScore(
  raw: number,
  shiftMean: number,
  shiftStd: number,
  overallMean: number,
  overallStd: number
): number {
  const value = shiftStd === 0 ? overallMean : ((raw - shiftMean) / shiftStd) * overallStd + overallMean;
  return Math.round(value * 100) / 100;
}

describe('Scoring and normalisation math', () => {
  it('scores +1 correct, -0.25 wrong, 0 blank, +1 dropped, and multi-answer questions', () => {
    const items: KeyItem[] = [
      { questionNo: 1, correctOptions: ['A'], dropped: false },
      { questionNo: 2, correctOptions: ['B', 'C'], dropped: false },
      { questionNo: 3, correctOptions: ['D'], dropped: false },
      { questionNo: 4, correctOptions: ['A'], dropped: false },
      { questionNo: 5, correctOptions: ['B'], dropped: true },
    ];
    const answers = {
      1: 'A', // +1
      2: 'C', // +1 (multi-correct)
      3: 'A', // -0.25 (wrong)
      // 4 blank -> 0
      // 5 blank, but dropped -> +1
    };

    const res = scoreAnswers(answers, items);
    expect(res.correct).toBe(2);
    expect(res.wrong).toBe(1);
    expect(res.blank).toBe(1);
    expect(res.dropped).toBe(1);
    expect(res.raw).toBe(2.75);
    expect(res.outcomes.find((o) => o.q === 5)?.outcome).toBe('dropped');
  });

  it('supports array answers and returns identical result to object answers', () => {
    const items: KeyItem[] = [
      { questionNo: 1, correctOptions: ['A'], dropped: false },
      { questionNo: 2, correctOptions: ['B'], dropped: false },
      { questionNo: 3, correctOptions: ['C'], dropped: true },
    ];
    const asObj = scoreAnswers({ 1: 'A', 2: 'D', 3: '' }, items);
    const asArr = scoreAnswers(['A', 'D', ''], items);
    expect(asObj).toEqual(asArr);
    expect(asObj.raw).toBe(1.75);
  });

  it('property: raw score bounds, conservation of question count, and normalisation stability', () => {
    const optionArb = fc.constantFrom('A', 'B', 'C', 'D', '');
    const keyArb = fc.array(
      fc.record({
        correctOptions: fc.subarray(['A', 'B', 'C', 'D'], { minLength: 1, maxLength: 2 }),
        dropped: fc.boolean(),
      }),
      { minLength: 5, maxLength: 50 }
    );

    fc.assert(
      fc.property(keyArb, fc.array(optionArb, { minLength: 50, maxLength: 50 }), (rawKey, ansArr) => {
        const items: KeyItem[] = rawKey.map((k, idx) => ({
          questionNo: idx + 1,
          correctOptions: k.correctOptions,
          dropped: k.dropped,
        }));
        const answers = Object.fromEntries(ansArr.slice(0, items.length).map((a, i) => [String(i + 1), a]));
        const result = scoreAnswers(answers, items);

        expect(result.correct + result.wrong + result.blank + result.dropped).toBe(items.length);
        expect(result.raw).toBeGreaterThanOrEqual(-0.25 * items.length);
        expect(result.raw).toBeLessThanOrEqual(items.length);

        const n = normaliseScore(result.raw, 10, 5, 20, 4);
        expect(Number.isFinite(n)).toBe(true);
        expect(normaliseScore(result.raw, 10, 0, 20, 4)).toBe(20);
      }),
      { numRuns: 150 }
    );
  });
});
