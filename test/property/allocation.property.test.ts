// Invariants 2 and 3 under many random inputs and random action sequences
// (allocate, cancel a centre, re-run), not hand-picked cases.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { allocate, relocate, type AllocationApplicant, type Slot } from '../../src/services/exam/allocation';
import { allocationViolations } from '../unit/allocation-invariants';

const districts = ['D01', 'D02', 'D03', 'D04'];

const slotArb = fc.record({
  centre: fc.integer({ min: 1, max: 8 }),
  district: fc.constantFrom(...districts),
  capacity: fc.integer({ min: 1, max: 12 }),
  ground: fc.integer({ min: 0, max: 4 }),
  scribe: fc.integer({ min: 0, max: 2 }),
});

const worldArb = fc
  .record({
    centres: fc.uniqueArray(slotArb, { minLength: 1, maxLength: 8, selector: (s) => s.centre }),
    applicants: fc.array(
      fc.record({
        prefs: fc.shuffledSubarray(districts, { minLength: 3, maxLength: 3 }),
        appliedAt: fc.integer({ min: 0, max: 1000 }),
        ground: fc.boolean(),
        scribe: fc.boolean(),
      }),
      { maxLength: 120 },
    ),
  })
  .map(({ centres, applicants }) => {
    const slots: Slot[] = centres.flatMap((c) =>
      [1, 2, 3].map((shift) => ({
        centreId: `C${c.centre}`,
        centreCode: `C${c.centre}`,
        district: c.district,
        shift,
        capacity: c.capacity,
        groundFloorSeats: Math.min(c.ground, c.capacity),
        scribeSeats: Math.min(c.scribe, c.ground, c.capacity),
      })),
    );
    const people: AllocationApplicant[] = applicants.map((a, i) => ({
      applicantId: `A${String(i).padStart(4, '0')}`,
      rollNo: `R${String(i).padStart(4, '0')}`,
      appliedAt: new Date(a.appliedAt * 1000).toISOString(),
      districtPrefs: a.prefs,
      needsGroundFloor: a.ground || a.scribe,
      needsScribe: a.scribe && a.ground,
    }));
    return { slots, people };
  });

describe('allocation properties', () => {
  it('never overfills, never double-seats, always meets accessibility needs', () => {
    fc.assert(
      fc.property(worldArb, ({ slots, people }) => {
        expect(allocationViolations(allocate(people, slots), people, slots)).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });

  it('is deterministic regardless of input order', () => {
    fc.assert(
      fc.property(worldArb, fc.integer(), ({ slots, people }, seed) => {
        const shuffled = [...people].sort((a, b) => ((a.applicantId.charCodeAt(4) * seed) % 7) - ((b.applicantId.charCodeAt(4) * seed) % 7));
        expect(allocate(shuffled, [...slots].reverse()).outputHash).toBe(allocate(people, slots).outputHash);
      }),
      { numRuns: 300 },
    );
  });

  it('keeps invariants through random sequences of cancellations', () => {
    fc.assert(
      fc.property(worldArb, fc.array(fc.integer({ min: 1, max: 8 }), { maxLength: 4 }), ({ slots, people }, cancels) => {
        let open = slots;
        let result = allocate(people, open);
        for (const centre of cancels) {
          const id = `C${centre}`;
          const next = relocate(result.assignments, people, open, id);
          open = open.filter((s) => s.centreId !== id);
          // Only people from the cancelled centre may move.
          const before = new Map(result.assignments.map((a) => [a.applicantId, a]));
          for (const a of next.assignments) {
            const old = before.get(a.applicantId);
            if (old && old.centreId !== id) expect(a).toEqual(old);
          }
          expect(allocationViolations({ ...next, unallocated: [...next.unallocated, ...result.unallocated] }, people, open)).toEqual([]);
          result = { ...next, unallocated: [...next.unallocated, ...result.unallocated] };
        }
      }),
      { numRuns: 300 },
    );
  });
});
