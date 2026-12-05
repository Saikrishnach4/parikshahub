import { describe, expect, it } from 'vitest';
import { explainChange, scoreSheet, type KeyItem } from '../../src/services/scoring/marking';

const key: KeyItem[] = [
  { q: 1, correct: ['A'], dropped: false },
  { q: 2, correct: ['B'], dropped: false },
  { q: 3, correct: ['C'], dropped: false },
  { q: 4, correct: ['D'], dropped: false },
];

describe('scoreSheet', () => {
  it('gives +1 for correct, -0.25 for wrong, 0 for blank', () => {
    const s = scoreSheet(
      [
        { q: 1, marked: ['A'] },
        { q: 2, marked: ['C'] },
        { q: 3, marked: [] },
        { q: 4, marked: ['D'] },
      ],
      key,
    );
    expect(s).toMatchObject({ raw: 1.75, correct: 2, wrong: 1, blank: 1 });
  });

  it('gives everyone +1 for a dropped question, even when blank', () => {
    const dropped = key.map((k) => (k.q === 3 ? { ...k, dropped: true } : k));
    const s = scoreSheet([{ q: 3, marked: [] }], dropped);
    expect(s.raw).toBe(1);
    expect(s.dropped).toBe(1);
  });

  it('accepts any of several correct answers', () => {
    const two = key.map((k) => (k.q === 2 ? { ...k, correct: ['B', 'D'] } : k));
    expect(scoreSheet([{ q: 2, marked: ['D'] }], two).raw).toBe(1);
  });

  it('scores a multiple mark as 0 and not as wrong', () => {
    const s = scoreSheet([{ q: 1, marked: ['A', 'B'] }], key);
    expect(s).toMatchObject({ raw: 0, wrong: 0, multiple: 1 });
  });
});

describe('explainChange', () => {
  it('lists only questions whose key change moved this candidate\'s marks', () => {
    const revised = key.map((k) => (k.q === 2 ? { ...k, correct: ['C'] } : k.q === 4 ? { ...k, dropped: true } : k));
    const answers = [
      { q: 1, marked: ['A'] },
      { q: 2, marked: ['C'] },
      { q: 4, marked: ['D'] },
    ];
    const changes = explainChange(answers, key, revised);
    expect(changes.map((c) => [c.q, c.deltaMarks])).toEqual([[2, 1.25]]);
  });
});
