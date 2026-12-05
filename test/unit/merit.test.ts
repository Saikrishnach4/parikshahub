import { describe, expect, it } from 'vitest';
import { rankAndSelect } from '../../src/services/scoring/merit';

const c = (rollNo: string, normalised: number, wrong: number, dob: string, prefs = ['D1']) => ({
  applicantId: rollNo,
  rollNo,
  dob,
  normalised,
  wrong,
  departmentPrefs: prefs,
});

describe('merit', () => {
  it('breaks ties by fewer wrong answers, then earlier date of birth, then roll number', () => {
    const ranked = rankAndSelect(
      [c('R4', 50, 3, '2000-01-01'), c('R3', 50, 2, '2001-01-01'), c('R2', 50, 2, '1999-01-01'), c('R1', 60, 9, '2002-01-01')],
      {},
    );
    expect(ranked.map((r) => r.rollNo)).toEqual(['R1', 'R2', 'R3', 'R4']);
  });

  it('fills posts in merit order using each candidate\'s preferences', () => {
    const ranked = rankAndSelect(
      [c('R1', 90, 0, '2000-01-01', ['A', 'B']), c('R2', 80, 0, '2000-01-01', ['A', 'B']), c('R3', 70, 0, '2000-01-01', ['A'])],
      { A: 1, B: 1 },
    );
    expect(ranked.map((r) => r.selectedFor)).toEqual(['A', 'B', null]);
  });
});
