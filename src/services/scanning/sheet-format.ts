// The answer-sheet "image" format used by the hub simulator and the OMR reader.
//
// A real hub sends a photo; we send a tiny grayscale bitmap with one pixel per
// bubble (150 rows x 4 columns), plus a text header that stands in for the
// printed barcode. The reader works like a real OMR: it looks at darkness.
//
//   PHS1
//   serial:<sheet serial>
//   roll:<roll number>
//   shift:<1..3>
//   questions:150
//   check:<first 16 hex chars of sha256(pixels)>
//   <blank line>
//   <questions x 4 bytes: 0 = black, 255 = white>
import { createHash } from 'node:crypto';
import type { MarkedAnswer } from '../../contracts/events';

export const OPTIONS = ['A', 'B', 'C', 'D'] as const;
/** Darker than this is a filled bubble. */
export const FILLED_BELOW = 100;
/** Lighter than this is an empty bubble. Anything in between needs a person. */
export const EMPTY_ABOVE = 170;

export interface SheetHeader {
  serial: string;
  rollNo: string;
  shift: number;
  questions: number;
}

export class CorruptSheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptSheetError';
  }
}

export interface ReadResult {
  header: SheetHeader;
  answers: MarkedAnswer[];
  /** Questions whose bubbles were too faint to call. Empty means machine-readable. */
  ambiguous: number[];
}

/** Builds a sheet image. `faint` questions get a half-filled bubble that the reader cannot call. */
export function encodeSheet(header: SheetHeader, answers: MarkedAnswer[], faint: number[] = []): Buffer {
  const pixels = Buffer.alloc(header.questions * OPTIONS.length, 255);
  for (const answer of answers) {
    for (const option of answer.marked) {
      const col = OPTIONS.indexOf(option as (typeof OPTIONS)[number]);
      if (col >= 0) pixels[(answer.q - 1) * OPTIONS.length + col] = 20;
    }
  }
  for (const q of faint) pixels[(q - 1) * OPTIONS.length] = 135;
  const text =
    `PHS1\nserial:${header.serial}\nroll:${header.rollNo}\nshift:${header.shift}\n` +
    `questions:${header.questions}\ncheck:${checksum(pixels)}\n\n`;
  return Buffer.concat([Buffer.from(text, 'ascii'), pixels]);
}

export function decodeSheet(image: Buffer): ReadResult {
  const split = image.indexOf('\n\n');
  if (split < 0 || !image.subarray(0, 5).equals(Buffer.from('PHS1\n'))) {
    throw new CorruptSheetError('not a ParikshaHub sheet image');
  }
  const fields = new Map<string, string>();
  for (const line of image.subarray(5, split).toString('ascii').split('\n')) {
    const at = line.indexOf(':');
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  const header: SheetHeader = {
    serial: fields.get('serial') ?? '',
    rollNo: fields.get('roll') ?? '',
    shift: Number(fields.get('shift')),
    questions: Number(fields.get('questions')),
  };
  if (!header.serial || !header.rollNo || !(header.shift >= 1) || !(header.questions > 0)) {
    throw new CorruptSheetError('header is missing fields');
  }
  const pixels = image.subarray(split + 2);
  if (pixels.length !== header.questions * OPTIONS.length) {
    throw new CorruptSheetError(`expected ${header.questions * OPTIONS.length} pixels, got ${pixels.length}`);
  }
  if (checksum(pixels) !== fields.get('check')) {
    throw new CorruptSheetError('pixel checksum does not match');
  }

  const answers: MarkedAnswer[] = [];
  const ambiguous: number[] = [];
  for (let q = 1; q <= header.questions; q++) {
    const marked: string[] = [];
    let unclear = false;
    OPTIONS.forEach((option, col) => {
      const value = pixels[(q - 1) * OPTIONS.length + col];
      if (value < FILLED_BELOW) marked.push(option);
      else if (value <= EMPTY_ABOVE) unclear = true;
    });
    if (unclear) ambiguous.push(q);
    answers.push({ q, marked });
  }
  return { header, answers, ambiguous };
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function checksum(pixels: Buffer): string {
  return sha256(pixels).slice(0, 16);
}
