// Who listens to what. Every process declares this whole topology when it starts,
// so an event published while its consumer is down (or not yet deployed) waits
// in that consumer's queue instead of being dropped.
import { Events } from './events';

export const Queues = {
  allocation: 'exam.allocation',
  admitCards: 'exam.admit-cards',
  ingest: 'scanning.ingest',
  scoring: 'scoring.sheets',
  scoringPipeline: 'scoring.pipeline',
  sms: 'notifications.sms',
  whatsapp: 'notifications.whatsapp',
  refunds: 'payments.refunds',
} as const;

/** Event queue name -> event types it receives. */
export const Subscriptions: Record<string, string[]> = {
  'registration.events': [Events.FeeSettled],
  'payments.events': [Events.ApplicantRegistered, Events.ObjectionFiled, Events.ObjectionDecided],
  'exam.events': [Events.ApplicantRegistered, Events.ApplicantPhotoUpdated, Events.FeeSettled],
  'scanning.events': [Events.ApplicantRegistered],
  'scoring.events': [
    Events.ApplicantRegistered,
    Events.SheetRead,
    Events.SheetFlagged,
    Events.ShiftScanClosed,
    Events.ObjectionPaid,
    Events.RefundCompleted,
  ],
  'lookup.events': [
    Events.ApplicantRegistered,
    Events.AdmitCardsQueued,
    Events.AdmitCardsIssued,
    Events.AdmitCardsInvalidated,
    Events.ResultRevisionStaged,
  ],
  'notifications.events': [
    Events.ApplicantRegistered,
    Events.AdmitCardsIssued,
    Events.ResultRevisionStaged,
    Events.SelectionChanged,
    Events.OpsAlert,
  ],
};

export const AllQueues = [...Object.values(Queues), ...Object.keys(Subscriptions)];
