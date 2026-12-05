export const QUEUES = {
  allocation: 'q.allocation.run',
  cardBulk: 'q.card.bulk',
  cardPriority: 'q.card.priority',
  cardUrgent: 'q.card.urgent',
  scanIngest: 'q.scan.ingest',
  scanScore: 'q.scan.score',
  scanRescore: 'q.scan.rescore',
  notifyFanout: 'q.notify.fanout',
  notifyWhatsapp: 'q.notify.whatsapp',
  notifySms: 'q.notify.sms',
  notifyPortal: 'q.notify.portal',
  notifyFallback: 'q.notify.fallback',
  departmentDeliver: 'q.department.deliver',
  publication: 'q.publication.run',
  projectionRebuild: 'q.projection.rebuild',
  deadletter: 'q.deadletter',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface AllocationJob {
  runId: string;
}

export interface CardBatchJob {
  runId: string;
  examId: string;
  candidateIds: string[];
  kind: 'bulk' | 'priority';
}

export interface CardUrgentJob {
  candidateId: string;
  reason: string;
  traceId?: string;
}

export interface ScanIngestJob {
  batchId: string;
}

export interface ScoreJob {
  examId: string;
  keyReleaseId: string;
  sheetIds: string[];
  runId: string;
}

export interface RescoreJob {
  runId: string;
  examId: string;
  keyReleaseId: string;
  sheetIds: string[];
}

export interface NotificationJob {
  deliveryId: string;
}

export interface DepartmentJob {
  departmentNotificationId: string;
}

export interface PublicationJob {
  revisionId: string;
}

export interface ProjectionRebuildJob {
  projection: string;
  revisionId?: string;
}

export type JobPayload =
  | AllocationJob
  | CardBatchJob
  | CardUrgentJob
  | ScanIngestJob
  | ScoreJob
  | RescoreJob
  | NotificationJob
  | DepartmentJob
  | PublicationJob
  | ProjectionRebuildJob;
