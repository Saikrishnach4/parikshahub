import { describe, expect, it } from 'vitest';
import { allocate, relocate } from '../../src/services/exam/allocation';
import { generateApplicants, generateCentres, slotsFor, toAllocationApplicant } from '../../src/seed/generate';
import { allocationViolations } from './allocation-invariants';

describe('allocation', () => {
  const centres = generateCentres(7, 45, 0.05);
  const slots = slotsFor(centres);
  const seats = slots.reduce((s, x) => s + x.capacity, 0);
  const applicants = generateApplicants(7, Math.floor(seats * 0.9), { districts: 30 }).map(toAllocationApplicant);

  it('seats everyone without overfilling and meets accessibility needs', () => {
    const result = allocate(applicants, slots);
    expect(allocationViolations(result, applicants, slots)).toEqual([]);
    expect(result.unallocated).toEqual([]);
  });

  it('gives exactly the same result when run again, whatever the input order', () => {
    const first = allocate(applicants, slots);
    const second = allocate([...applicants].reverse(), [...slots].reverse());
    expect(second.outputHash).toBe(first.outputHash);
  });

  it('prefers the first district preference', () => {
    const result = allocate(applicants, slots);
    const first = result.assignments.filter((a) => a.preferenceRank === 1).length;
    expect(first / result.assignments.length).toBeGreaterThan(0.7);
  });

  it('moves only the candidates of a cancelled centre and keeps their shift where it can', () => {
    const before = allocate(applicants, slots);
    const cancelled = centres[3].centreId;
    const after = relocate(before.assignments, applicants, slots, cancelled);
    const beforeBy = new Map(before.assignments.map((a) => [a.applicantId, a]));
    const movedIds = new Set(after.moved.map((m) => m.applicantId));
    for (const a of after.assignments) {
      const old = beforeBy.get(a.applicantId)!;
      if (old.centreId === cancelled) expect(movedIds.has(a.applicantId)).toBe(true);
      else expect(a).toEqual(old);
    }
    expect(after.assignments.some((a) => a.centreId === cancelled)).toBe(false);
    expect(allocationViolations(after, applicants, slots.filter((s) => s.centreId !== cancelled))).toEqual([]);
    const sameShift = after.moved.filter((m) => m.shift === beforeBy.get(m.applicantId)!.shift).length;
    expect(sameShift / after.moved.length).toBeGreaterThan(0.9);
  });
});
