export const ROLES = ['candidate', 'admin', 'finance', 'scanning', 'expert', 'department'] as const;
export type Role = (typeof ROLES)[number];

export interface JwtClaims {
  sub: string;
  role: Role;
  name: string;
  applicationNo?: string;
  departmentId?: string;
  iat?: number;
  exp?: number;
}

export const ACCESSIBILITY = ['none', 'ground_floor', 'scribe'] as const;
export type Accessibility = (typeof ACCESSIBILITY)[number];

export const APPLICATION_STATUS = [
  'draft',
  'submitted',
  'fee_pending',
  'confirmed',
  'withdrawn',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUS)[number];

export const PAYMENT_PURPOSE = ['exam_fee', 'objection'] as const;
export type PaymentPurpose = (typeof PAYMENT_PURPOSE)[number];

export const PAYMENT_STATUS = ['created', 'pending', 'succeeded', 'failed', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUS)[number];

export const CARD_STATUS = ['pending', 'generating', 'ready', 'failed', 'superseded'] as const;
export type CardStatus = (typeof CARD_STATUS)[number];

export const SHEET_STATUS = [
  'uploaded',
  'validated',
  'corrupt',
  'needs_review',
  'scored',
  'flagged_absent',
  'void',
] as const;
export type SheetStatus = (typeof SHEET_STATUS)[number];

export const NOTIFICATION_CHANNELS = ['portal', 'whatsapp', 'sms'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const EXAM_FEE_PAISE = 50_000;
export const OBJECTION_FEE_PAISE = 10_000;
export const SHIFTS = [1, 2, 3] as const;

export function formatPaise(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}
