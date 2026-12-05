import 'dotenv/config';

export type ServiceKey =
  | 'gateway'
  | 'identity'
  | 'application'
  | 'payment'
  | 'allocation'
  | 'admitcard'
  | 'scanning'
  | 'scoring'
  | 'notification'
  | 'readmodel';

const PORTS: Record<ServiceKey, number> = {
  gateway: 3000,
  identity: 3001,
  application: 3002,
  payment: 3003,
  allocation: 3004,
  admitcard: 3005,
  scanning: 3006,
  scoring: 3007,
  notification: 3008,
  readmodel: 3009,
};

const URL_ENV: Record<ServiceKey, string> = {
  gateway: 'GATEWAY_URL',
  identity: 'IDENTITY_URL',
  application: 'APPLICATION_URL',
  payment: 'PAYMENT_URL',
  allocation: 'ALLOCATION_URL',
  admitcard: 'ADMITCARD_URL',
  scanning: 'SCANNING_URL',
  scoring: 'SCORING_URL',
  notification: 'NOTIFICATION_URL',
  readmodel: 'READMODEL_URL',
};

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

export function databaseUrlFor(service: Exclude<ServiceKey, 'gateway'>): string {
  const explicit = process.env[`${service.toUpperCase()}_DATABASE_URL`];
  if (explicit) return explicit;
  const base = required('DATABASE_URL');
  const url = new URL(base);
  url.pathname = `/${process.env[`${service.toUpperCase()}_DATABASE_NAME`] ?? `pariksha_${service}`}`;
  return url.toString();
}

export function adminDatabaseUrl(): string {
  return required('DATABASE_URL');
}

export function serviceUrl(service: ServiceKey): string {
  return optional(URL_ENV[service], `http://localhost:${PORTS[service]}`);
}

export function servicePort(service: ServiceKey): number {
  const specific = process.env[`${service.toUpperCase()}_PORT`];
  if (specific) return Number(specific);
  if (service === 'gateway' && process.env.PORT) return Number(process.env.PORT);
  return PORTS[service];
}

export const config = {
  env: optional('NODE_ENV', 'development'),
  logLevel: optional('LOG_LEVEL', 'info'),
  redisUrl: required('REDIS_URL'),
  jwtSecret: optional('JWT_SECRET', 'pariksha-demo-jwt-secret-change-me'),
  internalToken: optional('INTERNAL_TOKEN', 'pariksha-demo-internal-token-change-me'),
  qrSigningKey: optional('QR_SIGNING_KEY', 'pariksha-demo-qr-key-change-me'),
  qrKeyId: optional('QR_KEY_ID', 'demo-1'),
  departmentWebhookSecret: optional(
    'DEPARTMENT_WEBHOOK_SECRET',
    'pariksha-demo-department-secret-change-me'
  ),
  paymentGatewaySecret: optional('PAYMENT_GATEWAY_SECRET', 'pariksha-gateway-secret'),
  smsWebhookSecret: optional('SMS_WEBHOOK_SECRET', 'pariksha-sms-secret'),
  whatsappWebhookSecret: optional('WHATSAPP_WEBHOOK_SECRET', 'pariksha-whatsapp-secret'),
  publicBaseUrl: optional(
    'PUBLIC_BASE_URL',
    process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : 'http://localhost:3000'
  ),
  corsOrigins: [
    ...optional('CORS_ORIGIN', 'http://localhost:3000,http://localhost:8080,http://localhost:5173')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ...(process.env.RAILWAY_PUBLIC_DOMAIN ? [`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`] : []),
  ],
  s3: {
    endpoint: optional('S3_ENDPOINT', 'http://localhost:9000'),
    publicEndpoint: optional('S3_PUBLIC_ENDPOINT', optional('S3_ENDPOINT', 'http://localhost:9000')),
    region: optional('S3_REGION', 'us-east-1'),
    accessKeyId: optional('S3_ACCESS_KEY', 'pariksha'),
    secretAccessKey: optional('S3_SECRET_KEY', 'pariksha_demo'),
    bucket: optional('S3_BUCKET', 'pariksha-files'),
    forcePathStyle: optional('S3_FORCE_PATH_STYLE', 'true') === 'true',
  },
  simulator: {
    paymentGatewayUrl: optional('PAYMENT_GATEWAY_URL', 'http://localhost:4101'),
    smsUrl: optional('SMS_VENDOR_URL', 'http://localhost:4102'),
    whatsappUrl: optional('WHATSAPP_VENDOR_URL', 'http://localhost:4103'),
    scanningHubUrl: optional('SCANNING_HUB_URL', 'http://localhost:4104'),
    departmentUrl: optional('DEPARTMENT_ENDPOINT_URL', 'http://localhost:4105'),
    seed: Number(optional('SIM_DEFAULT_SEED', '42')),
    smsRatePerSec: Number(optional('SIM_SMS_RATE_PER_SEC', '100')),
    whatsappRatePerSec: Number(optional('SIM_WHATSAPP_RATE_PER_SEC', '600')),
    smsDropRate: Number(optional('SIM_SMS_DROP_RATE', '0.02')),
    receiptTimeoutMs: Number(optional('SIM_RECEIPT_TIMEOUT_MS', '60000')),
  },
  seed: {
    applicants: Number(optional('SEED_APPLICANTS', '9000')),
    centres: Number(optional('SEED_CENTRES', '450')),
    districts: Number(optional('SEED_DISTRICTS', '30')),
    departments: Number(optional('SEED_DEPARTMENTS', '40')),
    posts: Number(optional('SEED_POSTS', '3200')),
    examId: optional('SEED_EXAM_ID', 'exam-demo'),
  },
  enableControl: optional('ENABLE_CONTROL', 'true') === 'true',
};

export function internalHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'x-internal-token': config.internalToken, ...extra };
}

export async function internalFetch(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('x-internal-token', config.internalToken);
  if (!headers.has('content-type') && init.body) headers.set('content-type', 'application/json');
  return fetch(url, { ...init, headers });
}
