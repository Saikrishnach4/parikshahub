// Shared checks for allocation invariants 2 and 3, used by unit and property tests.
import type { AllocationApplicant, AllocationResult, Slot } from '../../src/services/exam/allocation';

export function allocationViolations(result: AllocationResult, applicants: AllocationApplicant[], slots: Slot[]): string[] {
  const problems: string[] = [];
  const slotBy = new Map(slots.map((s) => [`${s.centreId}:${s.shift}`, s]));
  const used = new Map<string, number>();
  const seatsTaken = new Set<string>();
  const seen = new Set<string>();
  const byId = new Map(applicants.map((a) => [a.applicantId, a]));

  for (const a of result.assignments) {
    const key = `${a.centreId}:${a.shift}`;
    const slot = slotBy.get(key);
    if (!slot) {
      problems.push(`${a.applicantId} seated in unknown slot ${key}`);
      continue;
    }
    used.set(key, (used.get(key) ?? 0) + 1);
    if (seen.has(a.applicantId)) problems.push(`${a.applicantId} holds two seats`);
    seen.add(a.applicantId);
    const seat = `${key}:${a.seatNo}`;
    if (seatsTaken.has(seat)) problems.push(`seat ${seat} given twice`);
    seatsTaken.add(seat);
    if (a.seatNo < 1 || a.seatNo > slot.capacity) problems.push(`seat ${seat} outside 1..${slot.capacity}`);
    const who = byId.get(a.applicantId)!;
    if ((who.needsGroundFloor || who.needsScribe) && !(a.groundFloor && a.seatNo <= slot.groundFloorSeats)) {
      problems.push(`${a.applicantId} needs a ground-floor seat but got ${seat}`);
    }
  }
  for (const [key, count] of used) {
    const slot = slotBy.get(key)!;
    if (count > slot.capacity) problems.push(`slot ${key} overfilled: ${count} > ${slot.capacity}`);
    const scribes = result.assignments.filter((a) => `${a.centreId}:${a.shift}` === key && byId.get(a.applicantId)!.needsScribe);
    if (scribes.length > slot.scribeSeats) problems.push(`slot ${key} has ${scribes.length} scribes for ${slot.scribeSeats} places`);
  }
  for (const a of applicants) {
    if (!seen.has(a.applicantId) && !result.unallocated.includes(a.applicantId)) problems.push(`${a.applicantId} vanished`);
  }
  return problems;
}
