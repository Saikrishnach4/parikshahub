// Generated fake data. No real people: names are drawn from a small list of
// common words, phone numbers use the reserved 90000 prefix.
import type { AllocationApplicant, Slot } from '../services/exam/allocation';
import { SeededRandom } from '../lib/rand';

export const DISTRICT_COUNT = 30;
export const SHIFTS = [1, 2, 3];

export function districtCode(i: number): string {
  return `D${String(i + 1).padStart(2, '0')}`;
}

export function departmentCode(i: number): string {
  return `DEPT${String(i + 1).padStart(2, '0')}`;
}

export interface CentreSpec {
  centreId: string;
  code: string;
  name: string;
  district: string;
  seats: number;
  groundFloorSeats: number;
  scribeSeats: number;
}

/** `centreCount` centres spread across districts, each with 200..1200 seats times `seatScale`. */
export function generateCentres(seed: number, centreCount: number, seatScale = 1): CentreSpec[] {
  const rng = new SeededRandom(seed);
  const districts = Math.min(DISTRICT_COUNT, centreCount);
  return Array.from({ length: centreCount }, (_, i) => {
    const seats = Math.max(4, Math.round(rng.int(200, 1200) * seatScale));
    const groundFloorSeats = Math.max(2, Math.round(seats * 0.1));
    return {
      centreId: `C${String(i + 1).padStart(3, '0')}`,
      code: `C${String(i + 1).padStart(3, '0')}`,
      name: `Government School No. ${i + 1}`,
      district: districtCode(i % districts),
      seats,
      groundFloorSeats,
      scribeSeats: Math.max(1, Math.round(groundFloorSeats * 0.3)),
    };
  });
}

export function slotsFor(centres: CentreSpec[]): Slot[] {
  return centres.flatMap((c) =>
    SHIFTS.map((shift) => ({
      centreId: c.centreId,
      centreCode: c.code,
      district: c.district,
      shift,
      capacity: c.seats,
      groundFloorSeats: c.groundFloorSeats,
      scribeSeats: c.scribeSeats,
    })),
  );
}

const FIRST = ['Aarav', 'Diya', 'Kiran', 'Meera', 'Ravi', 'Sita', 'Arjun', 'Lakshmi', 'Vikram', 'Anjali', 'Rahul', 'Priya'];
const LAST = ['Rao', 'Reddy', 'Naidu', 'Sharma', 'Varma', 'Kumar', 'Das', 'Iyer', 'Patel', 'Singh'];

export interface ApplicantSpec {
  applicantId: string;
  rollNo: string;
  name: string;
  dob: string;
  phone: string;
  whatsappOptIn: boolean;
  districtPrefs: string[];
  departmentPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  feeWaiver: boolean;
  appliedAt: string;
}

export function rollNo(i: number): string {
  return `SSRB26${String(i + 1).padStart(7, '0')}`;
}

export function generateApplicants(
  seed: number,
  count: number,
  opts: { districts?: number; departments?: number; start?: Date } = {},
): ApplicantSpec[] {
  const rng = new SeededRandom(seed);
  const districts = Array.from({ length: opts.districts ?? DISTRICT_COUNT }, (_, i) => districtCode(i));
  const departments = Array.from({ length: opts.departments ?? 40 }, (_, i) => departmentCode(i));
  const start = (opts.start ?? new Date('2026-08-01T00:00:00Z')).getTime();
  return Array.from({ length: count }, (_, i) => {
    const needsScribe = rng.chance(0.003);
    const needsGroundFloor = needsScribe || rng.chance(0.01);
    const year = rng.int(1990, 2005);
    const month = String(rng.int(1, 12)).padStart(2, '0');
    const day = String(rng.int(1, 28)).padStart(2, '0');
    return {
      applicantId: `A${String(i + 1).padStart(7, '0')}`,
      rollNo: rollNo(i),
      name: `${rng.pick(FIRST)} ${rng.pick(LAST)}`,
      dob: `${year}-${month}-${day}`,
      phone: `+9190000${String(i).padStart(5, '0').slice(-5)}`,
      whatsappOptIn: rng.chance(0.8),
      districtPrefs: rng.sample(districts, 3),
      departmentPrefs: rng.sample(departments, 3),
      needsGroundFloor,
      needsScribe,
      feeWaiver: rng.chance(0.2),
      // Applications arrive over about a month, in index order with jitter.
      appliedAt: new Date(start + i * 1000 + rng.int(0, 999)).toISOString(),
    };
  });
}

export function toAllocationApplicant(a: ApplicantSpec): AllocationApplicant {
  return {
    applicantId: a.applicantId,
    rollNo: a.rollNo,
    appliedAt: a.appliedAt,
    districtPrefs: a.districtPrefs,
    needsGroundFloor: a.needsGroundFloor,
    needsScribe: a.needsScribe,
  };
}
