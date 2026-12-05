// Invariant 4 as properties: however many times, in whatever order, sheets are
// uploaded (duplicates, conflicting pictures, corrupt images and rescans),
// each serial is stored exactly once and a readable image is never replaced.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classifyUpload } from '../../src/services/scanning/sheets';
import { decodeSheet, encodeSheet } from '../../src/services/scanning/sheet-format';

type Variant = 'good' | 'other' | 'corrupt';
interface Stored {
  sha256: string;
  readState: string;
}

/** Plays a sequence of uploads against the same rules acceptUpload uses. */
function play(uploads: Array<{ serial: number; variant: Variant }>) {
  const store = new Map<number, Stored>();
  const outcomes: string[] = [];
  for (const u of uploads) {
    const digest = `${u.serial}:${u.variant}`;
    const existing = store.get(u.serial);
    const outcome = classifyUpload(existing, digest);
    outcomes.push(outcome);
    const readState = u.variant === 'corrupt' ? 'CORRUPT' : 'READ'; // what ingest would decide
    if (outcome === 'NEW' || outcome === 'REPLACED_CORRUPT') store.set(u.serial, { sha256: digest, readState });
  }
  return { store, outcomes };
}

const upload = fc.record({ serial: fc.integer({ min: 1, max: 8 }), variant: fc.constantFrom<Variant>('good', 'other', 'corrupt') });

describe('scanning invariant 4 (properties)', () => {
  it('stores every uploaded serial exactly once', () => {
    fc.assert(
      fc.property(fc.array(upload, { maxLength: 60 }), (uploads) => {
        const { store, outcomes } = play(uploads);
        expect(store.size).toBe(new Set(uploads.map((u) => u.serial)).size);
        expect(outcomes.filter((o) => o === 'NEW').length).toBe(store.size);
      }),
    );
  });

  it('never replaces a readable image, and a rescan always replaces a corrupt one', () => {
    fc.assert(
      fc.property(fc.array(upload, { maxLength: 60 }), (uploads) => {
        const store = new Map<number, Stored>();
        for (const u of uploads) {
          const before = store.get(u.serial);
          const digest = `${u.serial}:${u.variant}`;
          const outcome = classifyUpload(before, digest);
          if (before?.readState === 'READ') expect(['DUPLICATE', 'CONFLICT']).toContain(outcome);
          if (before?.readState === 'CORRUPT' && before.sha256 !== digest) expect(outcome).toBe('REPLACED_CORRUPT');
          if (outcome === 'NEW' || outcome === 'REPLACED_CORRUPT') store.set(u.serial, { sha256: digest, readState: u.variant === 'corrupt' ? 'CORRUPT' : 'READ' });
        }
      }),
    );
  });

  it('gives the same result whatever order duplicates arrive in', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 40 }), fc.integer(), (serials, seed) => {
        const uploads = serials.map((serial) => ({ serial, variant: 'good' as Variant }));
        const shuffled = [...uploads].sort((a, b) => ((a.serial * 7919 + seed) % 13) - ((b.serial * 7919 + seed) % 13));
        expect([...play(uploads).store.entries()].sort()).toEqual([...play(shuffled).store.entries()].sort());
      }),
    );
  });

  it('reads back exactly what the candidate marked', () => {
    const answer = fc.subarray(['A', 'B', 'C', 'D']);
    fc.assert(
      fc.property(fc.array(answer, { minLength: 1, maxLength: 150 }), fc.integer({ min: 1, max: 3 }), (marks, shift) => {
        const answers = marks.map((marked, i) => ({ q: i + 1, marked }));
        const header = { serial: 'S', rollNo: 'R', shift, questions: answers.length };
        const read = decodeSheet(encodeSheet(header, answers));
        expect(read.answers).toEqual(answers);
        expect(read.ambiguous).toEqual([]);
      }),
      { numRuns: 50 },
    );
  });
});
