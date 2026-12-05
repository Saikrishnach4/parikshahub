import { describe, expect, it } from 'vitest';
import { computeParams, normalise, round2 } from '../../src/services/scoring/normalisation';

describe('normalisation', () => {
  it('applies the formula from the brief', () => {
    const scores = [
      { sheetId: 'a', shift: 1, raw: 10 },
      { sheetId: 'b', shift: 1, raw: 20 },
      { sheetId: 'c', shift: 2, raw: 30 },
      { sheetId: 'd', shift: 2, raw: 50 },
    ];
    const p = computeParams(scores);
    // shift 1: mean 15, sd 5; shift 2: mean 40, sd 10; overall: mean 27.5, sd ~14.79
    expect(p.shifts[0]).toMatchObject({ mean: 15, sd: 5 });
    const overallSd = Math.sqrt(((10 - 27.5) ** 2 + (20 - 27.5) ** 2 + (30 - 27.5) ** 2 + (50 - 27.5) ** 2) / 4);
    expect(normalise(20, 1, p)).toBe(round2(1 * overallSd + 27.5));
    expect(normalise(30, 2, p)).toBe(round2(-1 * overallSd + 27.5));
  });

  it('gives the overall mean when a shift has no spread', () => {
    const p = computeParams([
      { sheetId: 'a', shift: 1, raw: 5 },
      { sheetId: 'b', shift: 2, raw: 15 },
    ]);
    expect(normalise(5, 1, p)).toBe(10);
  });

  it('rounds half away from zero without float noise', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.344999)).toBe(2.34);
  });
});
