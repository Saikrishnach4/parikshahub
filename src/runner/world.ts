// Everything a scenario needs to know about its fake exam, generated from a seed.
// Same seed and size -> same applicants, centres, answers and keys.
import type { MarkedAnswer } from '../contracts/events';
import { SeededRandom } from '../lib/rand';
import { departmentCode, generateApplicants, generateCentres, type ApplicantSpec, type CentreSpec } from '../seed/generate';
import type { KeyItem } from '../services/scoring/marking';
import type { PaperSheet } from '../simulators/hub-client';

export const OPTIONS = ['A', 'B', 'C', 'D'];

export interface World {
  seed: number;
  size: number;
  questions: number;
  applicants: ApplicantSpec[];
  centres: CentreSpec[];
  posts: Record<string, number>;
  /** The true key per shift; the provisional key has 3 deliberate mistakes. */
  trueKeys: Record<number, KeyItem[]>;
  provisionalKeys: Record<number, KeyItem[]>;
  ability: Map<string, number>;
}

export function buildWorld(seed: number, size: number, questions = 150): World {
  const rng = new SeededRandom(seed);
  const centreCount = Math.max(6, Math.min(450, Math.round(size / 40)));
  // Seats for about 1.4x the candidates, so allocation and relocation have room.
  const seatScale = (1.4 * size) / (3 * centreCount * 700);
  const centres = generateCentres(seed, centreCount, seatScale);
  const districts = Math.min(30, centreCount);
  const applicants = generateApplicants(seed, size, { districts, departments: 40 });
  const totalPosts = Math.max(40, Math.round(size * 0.05));
  const posts: Record<string, number> = {};
  for (let i = 0; i < 40; i++) posts[departmentCode(i)] = Math.floor(totalPosts / 40) + (i < totalPosts % 40 ? 1 : 0);

  const trueKeys: Record<number, KeyItem[]> = {};
  const provisionalKeys: Record<number, KeyItem[]> = {};
  for (const shift of [1, 2, 3]) {
    trueKeys[shift] = Array.from({ length: questions }, (_, i) => ({ q: i + 1, correct: [rng.pick(OPTIONS)], dropped: false }));
    // Provisional mistakes on questions 5, 17 and 42 (or the last ones on a short paper).
    provisionalKeys[shift] = trueKeys[shift].map((k) => {
      if ([5, 17, 42].map((q) => Math.min(q, questions)).includes(k.q)) {
        return { ...k, correct: [OPTIONS[(OPTIONS.indexOf(k.correct[0]) + 1) % 4]] };
      }
      return k;
    });
  }
  const ability = new Map(applicants.map((a) => [a.applicantId, 0.35 + rng.next() * 0.55]));
  return { seed, size, questions, applicants, centres, posts, trueKeys, provisionalKeys, ability };
}

/** The revised key from scenario 10: fixes the 3 mistakes and drops one question (question 9). */
export function revisedKey(world: World, shift: number): KeyItem[] {
  const drop = Math.min(9, world.questions);
  return world.trueKeys[shift].map((k) => (k.q === drop ? { ...k, dropped: true } : k));
}

/** What a candidate wrote. Shift 2 is a harder paper, so normalisation matters. */
export function answersFor(world: World, applicantId: string, shift: number): MarkedAnswer[] {
  const rng = new SeededRandom(world.seed * 7919 + Number(applicantId.slice(1)));
  const skill = (world.ability.get(applicantId) ?? 0.5) - (shift === 2 ? 0.12 : 0);
  return world.trueKeys[shift].map((k) => {
    const roll = rng.next();
    if (roll < 0.08) return { q: k.q, marked: [] };
    if (roll < 0.09) return { q: k.q, marked: ['A', 'B'] };
    if (rng.next() < skill) return { q: k.q, marked: [k.correct[0]] };
    return { q: k.q, marked: [OPTIONS[(OPTIONS.indexOf(k.correct[0]) + 1 + rng.int(0, 2)) % 4]] };
  });
}

export function serialFor(rollNo: string, shift: number): string {
  return `SH${shift}-${rollNo}`;
}

export function paperSheet(world: World, a: ApplicantSpec, shift: number): PaperSheet {
  return { serial: serialFor(a.rollNo, shift), rollNo: a.rollNo, shift, answers: answersFor(world, a.applicantId, shift) };
}
