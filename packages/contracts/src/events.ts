export type ServiceName =
  | 'identity'
  | 'application'
  | 'payment'
  | 'allocation'
  | 'admitcard'
  | 'scanning'
  | 'scoring'
  | 'notification'
  | 'readmodel'
  | 'gateway'
  | 'simulator';

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  version: number;
  occurredAt: string;
  producer: ServiceName;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  traceparent?: string;
  payload: T;
}

export type EventType =
  | 'candidate.registered'
  | 'application.submitted'
  | 'application.confirmed'
  | 'application.withdrawn'
  | 'application.photo.changed'
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.refunded'
  | 'allocation.run.completed'
  | 'centre.cancelled'
  | 'centre.reallocated'
  | 'admit_card.batch.generated'
  | 'admit_card.reissued'
  | 'admit_card.invalidated'
  | 'scan.batch.completed'
  | 'sheet.review.required'
  | 'sheet.resolved'
  | 'attendance.recorded'
  | 'scoring.key_release.activated'
  | 'scoring.run.completed'
  | 'scoring.normalisation.activated'
  | 'objection.upheld'
  | 'result.revision.prepared'
  | 'result.revision.published'
  | 'result.selection.changed';

export interface CandidateRegisteredPayload {
  candidateId: string;
  applicationNo: string;
  name: string;
  phone: string;
  email?: string;
}

export interface ApplicationSubmittedPayload {
  applicationId: string;
  candidateId: string;
  examId: string;
  applicationNo: string;
  postId: string;
  submittedAtUs: number;
  districtPreferences: string[];
  accessibility: string;
  scribe: boolean;
}

export interface ApplicationConfirmedPayload {
  applicationId: string;
  candidateId: string;
  examId: string;
  applicationNo: string;
  confirmationSeq: number;
  postId: string;
  districtPreferences: string[];
  accessibility: string;
  scribe: boolean;
  dob: string;
}

export interface ApplicationWithdrawnPayload {
  applicationId: string;
  candidateId: string;
  examId: string;
  reason: string;
}

export interface ApplicationPhotoChangedPayload {
  applicationId: string;
  candidateId: string;
  examId: string;
  photoKey: string;
  photoHash: string;
}

export interface PaymentSucceededPayload {
  paymentId: string;
  intentId: string;
  applicationId: string;
  candidateId: string;
  purpose: string;
  subjectId?: string;
  amountPaise: number;
  providerPaymentId: string;
  providerEventId: string;
}

export interface PaymentFailedPayload {
  intentId: string;
  applicationId: string;
  candidateId: string;
  purpose: string;
  subjectId?: string;
  reason: string;
}

export interface PaymentRefundedPayload {
  refundId: string;
  paymentId: string;
  candidateId: string;
  objectionId: string;
  amountPaise: number;
}

export interface AllocationRunCompletedPayload {
  runId: string;
  examId: string;
  allocated: number;
  unallocated: number;
  checksum: string;
  inputHash: string;
}

export interface CentreCancelledPayload {
  examId: string;
  centreId: string;
  shiftId: number | null;
  reason: string;
  affected: number;
}

export interface CentreReallocatedPayload {
  examId: string;
  centreId: string;
  moved: number;
  unplaced: number;
  candidates: Array<{ candidateId: string; oldCardId?: string }>;
}

export interface AdmitCardBatchGeneratedPayload {
  runId: string;
  examId: string;
  cards: Array<{
    cardId: string;
    candidateId: string;
    version: number;
    objectKey: string;
    centreId: string;
    shiftId: number;
    photoHash: string;
  }>;
  count: number;
}

export interface AdmitCardReissuedPayload {
  cardId: string;
  oldCardId?: string;
  candidateId: string;
  examId: string;
  version: number;
  objectKey: string;
  reason: string;
}

export interface AdmitCardInvalidatedPayload {
  cardId: string;
  candidateId: string;
  examId: string;
  reason: string;
}

export interface ScanBatchCompletedPayload {
  batchId: string;
  hubId: string;
  examId: string;
  centreId: string;
  shiftId: number;
  sheetIds: string[];
  count: number;
  needsReview: number;
  corrupt: number;
}

export interface SheetReviewRequiredPayload {
  sheetId: string;
  batchId: string;
  candidateId: string;
  reason: string;
}

export interface SheetResolvedPayload {
  sheetId: string;
  candidateId: string;
  resolvedBy: string;
}

export interface AttendanceRecordedPayload {
  centreId: string;
  shiftId: number;
  records: Array<{
    candidateId: string;
    status: 'present' | 'absent';
    effectiveAt: string;
    sourceSeq: number;
  }>;
}

export interface KeyReleaseActivatedPayload {
  releaseId: string;
  examId: string;
  versionNo: number;
  reason: string;
  keys: Array<{
    shiftId: number;
    keyId: string;
    items: Array<{ questionNo: number; correctOptions: string[]; dropped: boolean }>;
  }>;
}

export interface ScoringRunCompletedPayload {
  runId: string;
  examId: string;
  keyReleaseId: string;
  scored: number;
  skipped: number;
  checksum: string;
  reason: string;
}

export interface NormalisationActivatedPayload {
  normalisationId: string;
  examId: string;
  keyReleaseId: string;
  versionNo: number;
  stats: Record<string, { mean: number; sd: number; count: number }>;
  reason: string;
}

export interface ObjectionUpheldPayload {
  objectionId: string;
  candidateId: string;
  examId: string;
  shiftId: number;
  questionNo: number;
  keyId: string;
  reason: string;
}

export interface ResultRevisionPreparedPayload {
  revisionId: string;
  examId: string;
  revisionNo: number;
  visibleAt: string;
  meritHash: string;
  totalCandidates: number;
}

export interface ResultRevisionPublishedPayload {
  revisionId: string;
  examId: string;
  revisionNo: number;
  visibleAt: string;
  meritHash: string;
  totalCandidates: number;
  reason: string;
  changedCandidates?: number;
  selectionCount?: number;
}

export interface ResultSelectionChangedPayload {
  revisionId: string;
  examId: string;
  revisionNo: number;
  departmentIds: string[];
  changedCandidates: number;
}

export const EVENT_CATALOGUE: Array<{
  type: EventType;
  versions: number[];
  producer: ServiceName;
  consumers: ServiceName[];
  description: string;
}> = [
  { type: 'candidate.registered', versions: [1], producer: 'identity', consumers: ['application', 'notification'], description: 'A candidate account was created.' },
  { type: 'application.submitted', versions: [1], producer: 'application', consumers: ['payment', 'notification'], description: 'An application was submitted and is awaiting fee settlement.' },
  { type: 'application.confirmed', versions: [1], producer: 'application', consumers: ['allocation', 'readmodel'], description: 'Fee or waiver settled; the application is eligible for allocation.' },
  { type: 'application.withdrawn', versions: [1], producer: 'application', consumers: ['allocation', 'admitcard', 'scoring'], description: 'A candidate withdrew; any seat and card must be invalidated.' },
  { type: 'application.photo.changed', versions: [1], producer: 'application', consumers: ['admitcard'], description: 'Photo changed; only that candidate card needs urgent regeneration.' },
  { type: 'payment.succeeded', versions: [1], producer: 'payment', consumers: ['application', 'scoring', 'notification'], description: 'A verified gateway success; exactly-once effect at the ledger.' },
  { type: 'payment.failed', versions: [1], producer: 'payment', consumers: ['application'], description: 'A verified gateway failure.' },
  { type: 'payment.refunded', versions: [1], producer: 'payment', consumers: ['scoring', 'notification'], description: 'An upheld objection refund completed exactly once.' },
  { type: 'allocation.run.completed', versions: [1], producer: 'allocation', consumers: ['admitcard', 'readmodel'], description: 'An allocation run committed with a deterministic checksum.' },
  { type: 'centre.cancelled', versions: [1], producer: 'allocation', consumers: ['allocation', 'admitcard', 'notification'], description: 'A centre or centre-shift was cancelled.' },
  { type: 'centre.reallocated', versions: [1], producer: 'allocation', consumers: ['admitcard', 'notification'], description: 'Affected candidates were moved without disturbing anyone else.' },
  { type: 'admit_card.batch.generated', versions: [1], producer: 'admitcard', consumers: ['readmodel', 'notification'], description: 'A batch of cards reached READY.' },
  { type: 'admit_card.reissued', versions: [1], producer: 'admitcard', consumers: ['readmodel', 'notification'], description: 'A single card was replaced by a higher version.' },
  { type: 'admit_card.invalidated', versions: [1], producer: 'admitcard', consumers: ['readmodel'], description: 'A card or selection was withdrawn; QR verification must fail closed.' },
  { type: 'scan.batch.completed', versions: [1], producer: 'scanning', consumers: ['scoring'], description: 'Every expected sheet in a batch is accounted for.' },
  { type: 'sheet.review.required', versions: [1], producer: 'scanning', consumers: ['notification'], description: 'A sheet cannot be machine-read and needs a human.' },
  { type: 'sheet.resolved', versions: [1], producer: 'scanning', consumers: ['scoring'], description: 'A review-queue sheet was resolved.' },
  { type: 'attendance.recorded', versions: [1], producer: 'scanning', consumers: ['scoring'], description: 'Attendance facts arrived, possibly late or out of order.' },
  { type: 'scoring.key_release.activated', versions: [1], producer: 'scoring', consumers: ['scoring'], description: 'A key release was activated atomically across shifts.' },
  { type: 'scoring.run.completed', versions: [1], producer: 'scoring', consumers: ['scoring', 'readmodel'], description: 'A scoring or re-scoring run completed.' },
  { type: 'scoring.normalisation.activated', versions: [1], producer: 'scoring', consumers: ['scoring', 'readmodel'], description: 'A normalisation version was computed and activated.' },
  { type: 'objection.upheld', versions: [1], producer: 'scoring', consumers: ['payment', 'notification'], description: 'An objection was upheld; refund exactly once.' },
  { type: 'result.revision.prepared', versions: [1], producer: 'scoring', consumers: ['readmodel'], description: 'A result revision snapshot was built and is ready to project.' },
  { type: 'result.revision.published', versions: [1, 2], producer: 'scoring', consumers: ['notification', 'readmodel'], description: 'A revision became visible at visibleAt. v2 adds selection counts.' },
  { type: 'result.selection.changed', versions: [1], producer: 'scoring', consumers: ['notification'], description: 'A revision changed department selections.' },
];

export const RESULT_PUBLISHED_V2_EXTRA = ['changedCandidates', 'selectionCount'] as const;
