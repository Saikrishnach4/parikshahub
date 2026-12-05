// Full-scale allocation benchmark (scenario 2 at real size, in memory):
// 9 lakh applicants, 450 centres of 200–1,200 seats, 3 shifts. Runs the same
// allocate() the allocation worker runs, twice, and checks the invariants.
//   node dist/loadtest/allocation-bench.js [--applicants 900000] [--seed 42]
import { allocate } from '../services/exam/allocation';
import { generateApplicants, generateCentres, slotsFor, toAllocationApplicant } from '../seed/generate';

function flag(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

const seed = flag('seed', 42);
const count = flag('applicants', 900_000);
const slots = slotsFor(generateCentres(seed, 450, 1));
const seats = slots.reduce((n, s) => n + s.capacity, 0);
const applicants = generateApplicants(seed, count, { districts: 30, departments: 40 }).map(toAllocationApplicant);

let t = Date.now();
const first = allocate(applicants, slots);
const firstMs = Date.now() - t;
t = Date.now();
const second = allocate([...applicants].reverse(), slots);
const secondMs = Date.now() - t;

const used = new Map<string, number>();
for (const a of first.assignments) used.set(`${a.centreId}:${a.shift}`, (used.get(`${a.centreId}:${a.shift}`) ?? 0) + 1);
const overfilled = slots.filter((s) => (used.get(`${s.centreId}:${s.shift}`) ?? 0) > s.capacity).length;
const byId = new Map(applicants.map((a) => [a.applicantId, a]));
const accessibilityMisses = first.assignments.filter((a) => {
  const who = byId.get(a.applicantId)!;
  return (who.needsGroundFloor || who.needsScribe) && !a.groundFloor;
}).length;

console.log(JSON.stringify({
  applicants: count,
  seats,
  allocated: first.assignments.length,
  unallocated: first.unallocated.length,
  overfilledSlots: overfilled,
  accessibilityMisses,
  firstChoiceShare: Number((first.assignments.filter((a) => a.preferenceRank === 1).length / first.assignments.length).toFixed(3)),
  firstRunMs: firstMs,
  secondRunMs: secondMs,
  identicalOnRerun: first.outputHash === second.outputHash,
  outputHash: first.outputHash,
}, null, 2));
