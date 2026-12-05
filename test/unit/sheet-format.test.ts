import { describe, expect, it } from 'vitest';
import { CorruptSheetError, decodeSheet, encodeSheet } from '../../src/services/scanning/sheet-format';

const header = { serial: 'S-1', rollNo: 'R-1', shift: 2, questions: 5 };
const answers = [
  { q: 1, marked: ['A'] },
  { q: 2, marked: [] },
  { q: 3, marked: ['B', 'C'] },
  { q: 4, marked: ['D'] },
  { q: 5, marked: [] },
];

describe('sheet format', () => {
  it('round-trips answers', () => {
    const read = decodeSheet(encodeSheet(header, answers));
    expect(read.header).toEqual(header);
    expect(read.answers).toEqual(answers);
    expect(read.ambiguous).toEqual([]);
  });

  it('reports faint bubbles as needing a person', () => {
    expect(decodeSheet(encodeSheet(header, answers, [5])).ambiguous).toEqual([5]);
  });

  it('rejects a truncated upload as corrupt', () => {
    const image = encodeSheet(header, answers);
    expect(() => decodeSheet(image.subarray(0, image.length - 3))).toThrow(CorruptSheetError);
  });

  it('rejects flipped pixels as corrupt', () => {
    const image = Buffer.from(encodeSheet(header, answers));
    image[image.length - 1] = 0;
    expect(() => decodeSheet(image)).toThrow(CorruptSheetError);
  });
});
