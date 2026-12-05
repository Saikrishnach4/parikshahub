// The catalogue of events. docs/events.md describes each one in prose.
// Payloads carry only what consumers need; no service reads another's database.

export const Events = {
  ApplicantRegistered: 'applicant.registered',
  ApplicantPhotoUpdated: 'applicant.photo-updated',
  FeeSettled: 'payment.fee-settled',
  ObjectionPaid: 'payment.objection-paid',
  RefundCompleted: 'payment.refund-completed',
  AllocationCommitted: 'exam.allocation-committed',
  AdmitCardsQueued: 'exam.admit-cards-queued',
  AdmitCardsIssued: 'exam.admit-cards-issued',
  AdmitCardsInvalidated: 'exam.admit-cards-invalidated',
  SheetRead: 'scan.sheet-read',
  SheetFlagged: 'scan.sheet-flagged',
  ShiftScanClosed: 'scan.shift-closed',
  AttendanceRecorded: 'scan.attendance-recorded',
  KeyPublished: 'scoring.key-published',
  ObjectionFiled: 'scoring.objection-filed',
  ObjectionDecided: 'scoring.objection-decided',
  ResultRevisionStaged: 'scoring.result-revision-staged',
  SelectionChanged: 'scoring.selection-changed',
  OpsAlert: 'ops.alert',
} as const;

export interface ApplicantRegisteredV1 {
  applicantId: string;
  rollNo: string;
  name: string;
  dob: string; // YYYY-MM-DD
  phone: string;
  whatsappOptIn: boolean;
  districtPrefs: string[]; // exactly 3 district codes
  departmentPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  feeWaiver: boolean;
  appliedAt: string;
  photoKey: string;
  photoVersion: number;
}

export interface ApplicantPhotoUpdatedV1 {
  applicantId: string;
  photoKey: string;
  photoVersion: number;
}

export interface FeeSettledV1 {
  applicantId: string;
  orderId: string;
  mode: 'PAID' | 'WAIVED';
  amountPaise: number;
}

export interface ObjectionPaidV1 {
  objectionId: string;
  orderId: string;
}

export interface RefundCompletedV1 {
  objectionId: string;
  refundId: string;
  amountPaise: number;
}

export interface AllocationCommittedV1 {
  runId: string;
  outputHash: string;
  allocated: number;
  unallocated: number;
}

export interface AdmitCardRef {
  cardId: string;
  applicantId: string;
  rollNo: string;
  version: number;
  centreCode: string;
  centreName: string;
  district: string;
  shift: number;
  seatNo: number;
}

export interface AdmitCardsQueuedV1 {
  batchId: string;
  cards: Array<AdmitCardRef & { queuedSeq: number; urgent: boolean }>;
}

export interface AdmitCardsIssuedV1 {
  cards: Array<AdmitCardRef & { pdfKey: string; issuedAt: string }>;
}

export interface AdmitCardsInvalidatedV1 {
  cards: Array<{ cardId: string; applicantId: string; version: number; reason: string }>;
}

export interface MarkedAnswer {
  q: number; // 1..150
  marked: string[]; // [] blank, ['B'] single, ['A','C'] multiple marks
}

/** v1: responses as a compact string, one char per question ("A", "B", "C", "D", "-" blank, "*" multiple). */
export interface SheetReadV1 {
  sheetId: string;
  serial: string;
  applicantId: string;
  rollNo: string;
  shift: number;
  responses: string;
  imageKey: string;
  imageSha256: string;
  readMethod: 'MACHINE' | 'HUMAN';
}

/** v2: responses as structured answers, so a multiple mark keeps which bubbles were filled. */
export interface SheetReadV2 extends Omit<SheetReadV1, 'responses'> {
  answers: MarkedAnswer[];
}

export interface SheetFlaggedV1 {
  sheetId: string;
  serial: string;
  rollNo: string;
  shift: number;
  reason: 'CORRUPT' | 'UNREADABLE' | 'ABSENT' | 'DUPLICATE_CONFLICT' | 'NO_ATTENDANCE';
  detail: string;
}

export interface ShiftScanClosedV1 {
  shift: number;
  sheetCount: number;
  /** sha256 of the sorted sheet IDs, so scoring can prove it has exactly these sheets. */
  manifestHash: string;
  sheetIds: string[];
}

export interface AttendanceRecordedV1 {
  rollNo: string;
  shift: number;
  status: 'PRESENT' | 'ABSENT';
  recordedAt: string;
}

export interface KeyPublishedV1 {
  keyId: string;
  shift: number;
  version: number;
  stage: 'PROVISIONAL' | 'FINAL';
}

export interface ObjectionFiledV1 {
  objectionId: string;
  applicantId: string;
  shift: number;
  question: number;
  amountPaise: number;
}

export interface ObjectionDecidedV1 {
  objectionId: string;
  applicantId: string;
  upheld: boolean;
}

export interface ResultRevisionStagedV1 {
  revisionId: string;
  revisionNo: number;
  reason: string;
  publishAt: string;
  normalisationVersionId: string;
  snapshotKey: string;
  snapshotSha256: string;
  entryCount: number;
}

export interface SelectionChangedV1 {
  departmentCode: string;
  revisionNo: number;
  publishAt: string;
  reason: string;
  added: string[]; // roll numbers
  removed: string[];
  selected: Array<{ rollNo: string; rank: number }>;
}

export interface OpsAlertV1 {
  severity: 'info' | 'warning' | 'critical';
  source: string;
  message: string;
  ref?: string;
}
