// Marking one answer sheet against one answer key. Pure functions, no I/O.
//
// Rules from the brief: correct +1, wrong -0.25, blank 0, a dropped question
// gives everyone +1, and a question with several correct answers accepts any.
// Our decision: a question with more than one bubble filled earns 0 and is not
// counted as wrong (see docs/solution.md, decision D7).
import type { MarkedAnswer } from '../../contracts/events';

export interface KeyItem {
  q: number;
  correct: string[];
  dropped: boolean;
}

export type Outcome = 'correct' | 'wrong' | 'blank' | 'multiple' | 'dropped';

export interface QuestionMark {
  q: number;
  outcome: Outcome;
  /** Marks in quarter-points, so the arithmetic stays exact: +4, -1 or 0. */
  quarters: number;
}

export interface SheetScore {
  raw: number;
  correct: number;
  wrong: number;
  blank: number;
  multiple: number;
  dropped: number;
  questions: QuestionMark[];
}

export function markQuestion(answer: MarkedAnswer | undefined, item: KeyItem): QuestionMark {
  const marked = answer?.marked ?? [];
  if (item.dropped) return { q: item.q, outcome: 'dropped', quarters: 4 };
  if (marked.length === 0) return { q: item.q, outcome: 'blank', quarters: 0 };
  if (marked.length > 1 || marked[0] === '*') return { q: item.q, outcome: 'multiple', quarters: 0 };
  if (item.correct.includes(marked[0])) return { q: item.q, outcome: 'correct', quarters: 4 };
  return { q: item.q, outcome: 'wrong', quarters: -1 };
}

export function scoreSheet(answers: MarkedAnswer[], key: KeyItem[]): SheetScore {
  const byQuestion = new Map(answers.map((a) => [a.q, a]));
  const questions = key.map((item) => markQuestion(byQuestion.get(item.q), item));
  const count = (outcome: Outcome) => questions.filter((m) => m.outcome === outcome).length;
  const quarters = questions.reduce((sum, m) => sum + m.quarters, 0);
  return {
    raw: quarters / 4,
    correct: count('correct'),
    wrong: count('wrong'),
    blank: count('blank'),
    multiple: count('multiple'),
    dropped: count('dropped'),
    questions,
  };
}

export interface MarkChange {
  q: number;
  before: { correct: string[]; dropped: boolean; outcome: Outcome };
  after: { correct: string[]; dropped: boolean; outcome: Outcome };
  yourAnswer: string[];
  deltaMarks: number;
}

/** Explains, question by question, why a sheet's marks differ between two keys. */
export function explainChange(answers: MarkedAnswer[], oldKey: KeyItem[], newKey: KeyItem[]): MarkChange[] {
  const byQuestion = new Map(answers.map((a) => [a.q, a]));
  const oldByQ = new Map(oldKey.map((k) => [k.q, k]));
  const changes: MarkChange[] = [];
  for (const item of newKey) {
    const previous = oldByQ.get(item.q);
    if (!previous) continue;
    const keyChanged =
      previous.dropped !== item.dropped || previous.correct.slice().sort().join() !== item.correct.slice().sort().join();
    if (!keyChanged) continue;
    const before = markQuestion(byQuestion.get(item.q), previous);
    const after = markQuestion(byQuestion.get(item.q), item);
    if (before.quarters === after.quarters) continue; // key changed but this candidate's marks did not
    changes.push({
      q: item.q,
      before: { correct: previous.correct, dropped: previous.dropped, outcome: before.outcome },
      after: { correct: item.correct, dropped: item.dropped, outcome: after.outcome },
      yourAnswer: byQuestion.get(item.q)?.marked ?? [],
      deltaMarks: (after.quarters - before.quarters) / 4,
    });
  }
  return changes;
}
