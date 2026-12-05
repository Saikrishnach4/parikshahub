// The scanning hub: turns answer sheets into images and uploads them with the
// resumable protocol (manifest first, then one PUT per sheet). Faults:
//   breakAfter    stop after N uploads, as a dropped connection would
//   tornUploads   send a cut-off body first for these serials (server refuses it, hub retries)
//   corrupt       upload garbage for these serials (hash matches, image does not decode)
//   faint         make some bubbles too faint to read on these serials
import type { MarkedAnswer } from '../contracts/events';
import { Platform } from '../runner/client';
import { encodeSheet, sha256 } from '../services/scanning/sheet-format';

export interface PaperSheet {
  serial: string;
  rollNo: string;
  shift: number;
  answers: MarkedAnswer[];
}

export interface HubFaults {
  breakAfter?: number;
  tornUploads?: string[];
  corrupt?: string[];
  faint?: string[];
  /** A careless hub that sends every sheet again instead of only the missing ones. */
  forceAll?: boolean;
}

export function sheetImage(sheet: PaperSheet, questions: number, faults: HubFaults = {}): Buffer {
  if (faults.corrupt?.includes(sheet.serial)) {
    return Buffer.from(`PHS1\nserial:${sheet.serial}\nthis scan is damaged\n\n\u0000\u0001garbage`, 'latin1');
  }
  const faint = faults.faint?.includes(sheet.serial) ? [1 + (sheet.serial.length % questions)] : [];
  return encodeSheet({ serial: sheet.serial, rollNo: sheet.rollNo, shift: sheet.shift, questions }, sheet.answers, faint);
}

export interface UploadReport {
  batchId: string;
  uploaded: number;
  outcomes: Record<string, number>;
  broke: boolean;
  missingAfter: number;
}

/** Uploads one batch. Calling it again with the same batch resumes where it stopped. */
export async function uploadBatch(
  platform: Platform,
  token: string,
  batchId: string,
  sheets: PaperSheet[],
  questions: number,
  faults: HubFaults = {},
): Promise<UploadReport> {
  const images = new Map(sheets.map((s) => [s.serial, sheetImage(s, questions, faults)]));
  const opened = await platform.call<{ missing: string[] }>(
    'POST',
    '/api/scanning/batches',
    { batchId, sheets: sheets.map((s) => ({ serial: s.serial, sha256: sha256(images.get(s.serial)!) })) },
    token,
  );
  const outcomes: Record<string, number> = {};
  let uploaded = 0;
  const toSend = faults.forceAll ? sheets.map((s) => s.serial) : opened.missing;
  for (const serial of toSend) {
    if (faults.breakAfter !== undefined && uploaded >= faults.breakAfter) {
      return { batchId, uploaded, outcomes, broke: true, missingAfter: toSend.length - uploaded };
    }
    const image = images.get(serial)!;
    const path = `/api/scanning/batches/${encodeURIComponent(batchId)}/sheets/${encodeURIComponent(serial)}`;
    if (faults.tornUploads?.includes(serial)) {
      const torn = await platform.try('PUT', path, undefined, token, image.subarray(0, Math.floor(image.length / 2)));
      outcomes[`torn_${torn.status}`] = (outcomes[`torn_${torn.status}`] ?? 0) + 1;
    }
    const result = await platform.call<{ outcome: string }>('PUT', path, undefined, token, image);
    outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
    uploaded += 1;
  }
  const after = await platform.call<{ missing: string[] }>('GET', `/api/scanning/batches/${encodeURIComponent(batchId)}`, undefined, token);
  return { batchId, uploaded, outcomes, broke: false, missingAfter: after.missing.length };
}
