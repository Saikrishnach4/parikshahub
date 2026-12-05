// Normalisation across shifts, as the brief defines it:
//   normalised = (raw - shift mean) / shift SD * overall SD + overall mean, rounded to 2 dp.
// Decisions (docs/solution.md D8): population standard deviation; if a shift's SD
// is 0 every candidate in it gets the overall mean; rounding is half away from zero.
// Inputs are sorted before summing so the same data always gives the same bits.

export interface ShiftStats {
  shift: number;
  count: number;
  mean: number;
  sd: number;
}

export interface NormalisationParams {
  shifts: ShiftStats[];
  overallMean: number;
  overallSd: number;
}

export interface RawScore {
  sheetId: string;
  shift: number;
  raw: number;
}

export function meanAndSd(values: number[]): { mean: number; sd: number } {
  if (values.length === 0) return { mean: 0, sd: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  const variance = sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / sorted.length;
  return { mean, sd: Math.sqrt(variance) };
}

export function computeParams(scores: RawScore[]): NormalisationParams {
  const shiftNumbers = [...new Set(scores.map((s) => s.shift))].sort((a, b) => a - b);
  const shifts = shiftNumbers.map((shift) => {
    const values = scores.filter((s) => s.shift === shift).map((s) => s.raw);
    return { shift, count: values.length, ...meanAndSd(values) };
  });
  const overall = meanAndSd(scores.map((s) => s.raw));
  return { shifts, overallMean: overall.mean, overallSd: overall.sd };
}

export function normalise(raw: number, shift: number, params: NormalisationParams): number {
  const stats = params.shifts.find((s) => s.shift === shift);
  if (!stats) throw new Error(`No normalisation parameters for shift ${shift}`);
  if (stats.sd === 0) return round2(params.overallMean);
  return round2(((raw - stats.mean) / stats.sd) * params.overallSd + params.overallMean);
}

/** Rounds to 2 decimal places, half away from zero. toFixed(6) first strips float noise like 1.00499999. */
export function round2(value: number): number {
  const scaled = Number((Math.abs(value) * 100).toFixed(6));
  const rounded = Math.round(scaled) / 100;
  return value < 0 ? -rounded : rounded;
}
