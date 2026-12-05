// Event versioning. A consumer declares the newest version it understands.
// Older shapes are upcast step by step; a newer shape than it knows is parked
// (see broker.ts), never guessed at.
import { UnsupportedVersionError } from '../lib/errors';
import type { Message } from '../lib/message';
import { Events, type MarkedAnswer, type SheetReadV1, type SheetReadV2 } from './events';

type Upcaster = (payload: any) => any;

/** upcasters[type][n] turns version n into version n + 1. */
const upcasters: Record<string, Record<number, Upcaster>> = {
  [Events.SheetRead]: {
    1: (v1: SheetReadV1): SheetReadV2 => {
      const { responses, ...rest } = v1;
      return { ...rest, answers: responsesToAnswers(responses) };
    },
  },
};

/** v1 string -> v2 answers. "*" (multiple) cannot say which bubbles, so it becomes ["*"]. */
export function responsesToAnswers(responses: string): MarkedAnswer[] {
  return [...responses].map((ch, i) => ({
    q: i + 1,
    marked: ch === '-' ? [] : ch === '*' ? ['*'] : [ch],
  }));
}

export function answersToResponses(answers: MarkedAnswer[]): string {
  return answers
    .map((a) => (a.marked.length === 0 ? '-' : a.marked.length > 1 ? '*' : a.marked[0]))
    .join('');
}

/** Returns the payload in exactly version `wanted`, or throws UnsupportedVersionError. */
export function upcast<T>(message: Message, wanted: number): T {
  if (message.version > wanted) {
    throw new UnsupportedVersionError(message.type, message.version, wanted);
  }
  let payload = message.payload;
  for (let v = message.version; v < wanted; v++) {
    const step = upcasters[message.type]?.[v];
    if (!step) throw new Error(`No upcaster for ${message.type} v${v} -> v${v + 1}`);
    payload = step(payload);
  }
  return payload as T;
}
