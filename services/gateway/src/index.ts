import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { createProxyMiddleware, type Options } from 'http-proxy-middleware';
import { randomUUID } from 'node:crypto';
import { config, logger, servicePort, serviceUrl } from '@pariksha/platform';

const app = express();
app.disable('x-powered-by');
app.use(cors({ origin: config.corsOrigins }));
app.use((req, res, next) => {
  const traceId = req.header('x-trace-id') ?? randomUUID();
  (req as express.Request & { traceId: string }).traceId = traceId;
  res.setHeader('x-trace-id', traceId);
  next();
});

const proxyOptions = (target: string, prefix: string): Options => ({
  target,
  changeOrigin: true,
  xfwd: true,
  pathRewrite: (path) => `${prefix}${path}`,
  on: {
    proxyReq: (proxyReq, req) => {
      const traceId = (req as express.Request & { traceId?: string }).traceId;
      if (traceId) proxyReq.setHeader('x-trace-id', traceId);
    },
    error: (_error, _req, res) => {
      if ('writeHead' in res && !res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'BAD_GATEWAY', message: 'Upstream unavailable' } }));
      }
    },
  },
});

app.use(
  '/api/v1/webhooks/gateway',
  createProxyMiddleware(proxyOptions(serviceUrl('payment'), '/api/v1/webhooks/gateway'))
);
app.use(
  '/api/v1/webhooks/sms',
  createProxyMiddleware(proxyOptions(serviceUrl('notification'), '/api/v1/webhooks/sms'))
);
app.use(
  '/api/v1/webhooks/whatsapp',
  createProxyMiddleware(proxyOptions(serviceUrl('notification'), '/api/v1/webhooks/whatsapp'))
);

app.use(
  '/api/v1/sim/hub',
  createProxyMiddleware({ target: config.simulator.scanningHubUrl, changeOrigin: true })
);

const routes: Array<[string, string]> = [
  ['/api/v1/auth', serviceUrl('identity')],
  ['/api/v1/admin/users', serviceUrl('identity')],
  ['/api/v1/applications', serviceUrl('application')],
  ['/api/v1/admin/applications', serviceUrl('application')],
  ['/api/v1/me/payments', serviceUrl('payment')],
  ['/api/v1/payments', serviceUrl('payment')],
  ['/api/v1/admin/payments', serviceUrl('payment')],
  ['/api/v1/admin/allocation-runs', serviceUrl('allocation')],
  ['/api/v1/admin/centres', serviceUrl('allocation')],
  ['/api/v1/admin/centre-cancellations', serviceUrl('allocation')],
  ['/api/v1/me/allocation', serviceUrl('allocation')],
  ['/api/v1/admin/card-runs', serviceUrl('admitcard')],
  ['/api/v1/me/admit-card', serviceUrl('admitcard')],
  ['/api/v1/hubs', serviceUrl('scanning')],
  ['/api/v1/admin/attendance', serviceUrl('scanning')],
  ['/api/v1/admin/sheets', serviceUrl('scanning')],
  ['/api/v1/admin/keys', serviceUrl('scoring')],
  ['/api/v1/admin/key-releases', serviceUrl('scoring')],
  ['/api/v1/admin/scoring-runs', serviceUrl('scoring')],
  ['/api/v1/admin/normalisations', serviceUrl('scoring')],
  ['/api/v1/admin/result-revisions', serviceUrl('scoring')],
  ['/api/v1/me/objections', serviceUrl('scoring')],
  ['/api/v1/admin/objections', serviceUrl('scoring')],
  ['/api/v1/me/notifications', serviceUrl('notification')],
  ['/api/v1/departments', serviceUrl('notification')],
  ['/api/v1/admin/departments', serviceUrl('notification')],
  ['/api/v1/admin/notifications', serviceUrl('notification')],
  ['/api/v1/me/results', serviceUrl('readmodel')],
  ['/api/v1/public/verify', serviceUrl('readmodel')],
  ['/api/v1/admin/readmodels', serviceUrl('readmodel')],
  ['/api/v1/admin/clock', serviceUrl('readmodel')],
  ['/api/v1/admin/invariants', serviceUrl('readmodel')],
  ['/api/v1/admin/traces', serviceUrl('readmodel')],
];

for (const [prefix, target] of routes) {
  app.use(prefix, createProxyMiddleware(proxyOptions(target, prefix)));
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'gateway' });
});

const webDist = path.resolve(process.cwd(), 'apps/web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

app.use((_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
});

const port = servicePort('gateway');
app.listen(port, () => logger.info({ service: 'gateway', port }, 'gateway listening'));
