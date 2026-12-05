// Seat allocation. A pure function: the same applicants and slots always give
// exactly the same seats (invariant 3), and no slot is ever given more
// candidates than it has seats (invariant 2).
//
// A slot is one centre in one shift. Rules (docs/solution.md D4):
//  1. Candidates with accessibility needs are placed first, because the seats
//     they need are scarce. Scribe needs before ground-floor-only needs.
//  2. Within each group, earlier application time first; roll number breaks ties.
//  3. Each candidate tries their 1st, 2nd, then 3rd district. Inside a district we
//     choose the slot with the most free seats of the kind they need, so centres
//     fill evenly and a later cancellation has room to absorb people.
//  4. If none of their districts has room, they go to the emptiest slot anywhere
//     (preferenceRank 0) rather than being left without a seat.
//  5. Seats 1..groundFloor are on the ground floor. Accessible candidates take
//     those; everyone else takes upper-floor seats first.
import { createHash } from 'node:crypto';

export interface AllocationApplicant {
  applicantId: string;
  rollNo: string;
  appliedAt: string; // ISO timestamp
  districtPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface Slot {
  centreId: string;
  centreCode: string;
  district: string;
  shift: number;
  capacity: number;
  groundFloorSeats: number;
  scribeSeats: number;
}

export interface Assignment {
  applicantId: string;
  rollNo: string;
  centreId: string;
  centreCode: string;
  district: string;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
  preferenceRank: number; // 1..3, or 0 if placed outside their preferences
}

export interface AllocationResult {
  assignments: Assignment[];
  unallocated: string[];
  outputHash: string;
}

/** Mutable seat counters for one slot during a run. */
interface SlotState {
  slot: Slot;
  usedGround: number;
  usedUpper: number;
  usedScribe: number;
}

export function priorityGroup(a: AllocationApplicant): number {
  if (a.needsScribe) return 0;
  if (a.needsGroundFloor) return 1;
  return 2;
}

export function compareApplicants(a: AllocationApplicant, b: AllocationApplicant): number {
  const group = priorityGroup(a) - priorityGroup(b);
  if (group !== 0) return group;
  if (a.appliedAt !== b.appliedAt) return a.appliedAt < b.appliedAt ? -1 : 1;
  return a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0;
}

function freeSeats(s: SlotState): number {
  return s.slot.capacity - s.usedGround - s.usedUpper;
}

function freeGround(s: SlotState): number {
  return s.slot.groundFloorSeats - s.usedGround;
}

function needsAccessibleSeat(a: AllocationApplicant): boolean {
  return a.needsGroundFloor || a.needsScribe;
}

function fits(s: SlotState, a: AllocationApplicant): boolean {
  if (freeSeats(s) <= 0) return false;
  if (needsAccessibleSeat(a) && freeGround(s) <= 0) return false;
  if (a.needsScribe && s.usedScribe >= s.slot.scribeSeats) return false;
  return true;
}

/** How attractive a slot is for this applicant: more free seats of the kind they need is better. */
function roomFor(s: SlotState, a: AllocationApplicant): number {
  return needsAccessibleSeat(a) ? freeGround(s) : freeSeats(s);
}

function compareSlots(a: SlotState, b: SlotState): number {
  if (a.slot.centreCode !== b.slot.centreCode) return a.slot.centreCode < b.slot.centreCode ? -1 : 1;
  return a.slot.shift - b.slot.shift;
}

/** Picks the best slot from `options`; ties go to the lower centre code, then the lower shift. */
export function bestSlot(options: SlotState[], a: AllocationApplicant, preferShift?: number): SlotState | undefined {
  let best: SlotState | undefined;
  for (const s of options) {
    if (!fits(s, a)) continue;
    if (!best) {
      best = s;
      continue;
    }
    const sameShiftNow = preferShift !== undefined && s.slot.shift === preferShift;
    const sameShiftBest = preferShift !== undefined && best.slot.shift === preferShift;
    if (sameShiftNow !== sameShiftBest) {
      if (sameShiftNow) best = s;
      continue;
    }
    const diff = roomFor(s, a) - roomFor(best, a);
    if (diff > 0 || (diff === 0 && compareSlots(s, best) < 0)) best = s;
  }
  return best;
}

function takeSeat(s: SlotState, a: AllocationApplicant): { seatNo: number; groundFloor: boolean } {
  const upperFree = s.slot.capacity - s.slot.groundFloorSeats - s.usedUpper;
  if (needsAccessibleSeat(a) || upperFree <= 0) {
    s.usedGround += 1;
    if (a.needsScribe) s.usedScribe += 1;
    return { seatNo: s.usedGround, groundFloor: true };
  }
  s.usedUpper += 1;
  return { seatNo: s.slot.groundFloorSeats + s.usedUpper, groundFloor: false };
}

export function newSlotStates(slots: Slot[]): SlotState[] {
  return [...slots].map((slot) => ({ slot, usedGround: 0, usedUpper: 0, usedScribe: 0 })).sort(compareSlots);
}

function byDistrict(states: SlotState[]): Map<string, SlotState[]> {
  const map = new Map<string, SlotState[]>();
  for (const s of states) {
    const list = map.get(s.slot.district) ?? [];
    list.push(s);
    map.set(s.slot.district, list);
  }
  return map;
}

/** Places one applicant. Returns undefined if no slot anywhere can take them. */
export function place(
  a: AllocationApplicant,
  districts: Map<string, SlotState[]>,
  all: SlotState[],
  preferShift?: number,
): Assignment | undefined {
  for (let i = 0; i < a.districtPrefs.length; i++) {
    const chosen = bestSlot(districts.get(a.districtPrefs[i]) ?? [], a, preferShift);
    if (chosen) return toAssignment(a, chosen, i + 1);
  }
  const fallback = bestSlot(all, a, preferShift);
  return fallback ? toAssignment(a, fallback, 0) : undefined;
}

function toAssignment(a: AllocationApplicant, s: SlotState, preferenceRank: number): Assignment {
  const seat = takeSeat(s, a);
  return {
    applicantId: a.applicantId,
    rollNo: a.rollNo,
    centreId: s.slot.centreId,
    centreCode: s.slot.centreCode,
    district: s.slot.district,
    shift: s.slot.shift,
    seatNo: seat.seatNo,
    groundFloor: seat.groundFloor,
    preferenceRank,
  };
}

export function allocate(applicants: AllocationApplicant[], slots: Slot[]): AllocationResult {
  const states = newSlotStates(slots);
  const districts = byDistrict(states);
  const assignments: Assignment[] = [];
  const unallocated: string[] = [];
  for (const a of [...applicants].sort(compareApplicants)) {
    const assignment = place(a, districts, states);
    if (assignment) assignments.push(assignment);
    else unallocated.push(a.applicantId);
  }
  return finishResult(assignments, unallocated);
}

/**
 * Moves only the candidates seated in `cancelledCentreId`. Everyone else keeps
 * their seat. Moved candidates keep their shift where possible.
 */
export function relocate(
  current: Assignment[],
  applicants: AllocationApplicant[],
  slots: Slot[],
  cancelledCentreId: string,
): AllocationResult & { moved: Assignment[] } {
  const open = slots.filter((s) => s.centreId !== cancelledCentreId);
  const states = newSlotStates(open);
  const stateFor = new Map(states.map((s) => [`${s.slot.centreId}:${s.slot.shift}`, s]));
  const byId = new Map(applicants.map((a) => [a.applicantId, a]));
  const staying: Assignment[] = [];
  const leaving: Assignment[] = [];

  for (const seat of current) {
    if (seat.centreId === cancelledCentreId) {
      leaving.push(seat);
      continue;
    }
    staying.push(seat);
    const s = stateFor.get(`${seat.centreId}:${seat.shift}`);
    if (!s) continue;
    // Count existing seats so new seat numbers continue after the highest used.
    if (seat.groundFloor) s.usedGround = Math.max(s.usedGround, seat.seatNo);
    else s.usedUpper = Math.max(s.usedUpper, seat.seatNo - s.slot.groundFloorSeats);
    if (byId.get(seat.applicantId)?.needsScribe) s.usedScribe += 1;
  }

  const districts = byDistrict(states);
  const moved: Assignment[] = [];
  const unallocated: string[] = [];
  const movers = leaving
    .map((seat) => ({ seat, applicant: byId.get(seat.applicantId)! }))
    .sort((x, y) => compareApplicants(x.applicant, y.applicant));
  for (const { seat, applicant } of movers) {
    const assignment = place(applicant, districts, states, seat.shift);
    if (assignment) moved.push(assignment);
    else unallocated.push(applicant.applicantId);
  }
  return { ...finishResult([...staying, ...moved], unallocated), moved };
}

function finishResult(assignments: Assignment[], unallocated: string[]): AllocationResult {
  const sorted = [...assignments].sort((a, b) => (a.applicantId < b.applicantId ? -1 : 1));
  return { assignments: sorted, unallocated: [...unallocated].sort(), outputHash: hashAssignments(sorted) };
}

export function hashAssignments(assignments: Assignment[]): string {
  const hash = createHash('sha256');
  for (const a of assignments) {
    hash.update(`${a.applicantId}|${a.centreId}|${a.shift}|${a.seatNo}\n`);
  }
  return hash.digest('hex');
}
