// Merit order and department selection. Pure functions.
// Merit: higher normalised marks first; ties go to fewer wrong answers, then the
// earlier date of birth, then (our decision D9) the lower roll number, so the
// order is always total and repeatable.

export interface MeritInput {
  applicantId: string;
  rollNo: string;
  dob: string; // YYYY-MM-DD sorts correctly as text
  normalised: number;
  wrong: number;
  departmentPrefs: string[];
}

export interface RankedCandidate extends MeritInput {
  rank: number;
  selectedFor: string | null;
}

export function compareMerit(a: MeritInput, b: MeritInput): number {
  if (a.normalised !== b.normalised) return b.normalised - a.normalised;
  if (a.wrong !== b.wrong) return a.wrong - b.wrong;
  if (a.dob !== b.dob) return a.dob < b.dob ? -1 : 1;
  return a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0;
}

/** Ranks everyone, then fills each department's posts in merit order by the candidate's own preferences. */
export function rankAndSelect(candidates: MeritInput[], posts: Record<string, number>): RankedCandidate[] {
  const remaining = { ...posts };
  return [...candidates].sort(compareMerit).map((c, i) => {
    const selectedFor = c.departmentPrefs.find((d) => (remaining[d] ?? 0) > 0) ?? null;
    if (selectedFor) remaining[selectedFor] -= 1;
    return { ...c, rank: i + 1, selectedFor };
  });
}
