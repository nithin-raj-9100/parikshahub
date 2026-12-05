import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
  type Router,
} from 'express';
import cors from 'cors';
import type { Pool } from 'pg';
import { config } from './config.js';
import { AppError } from './errors.js';
import { newTraceId, parseTraceparent } from './ids.js';
import { logger, runWithTrace } from './logger.js';
import { traceRouter } from './tracing.js';

export type AsyncRoute = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

export function asyncHandler(fn: AsyncRoute) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export interface RawRoute {
  path: string;
  handler: AsyncRoute;
}

export interface AppOptions {
  name: string;
  routes: Router;
  rawRoutes?: RawRoute[];
  pool?: Pool;
  ready?: () => Promise<boolean>;
}

export function createApp(opts: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: config.corsOrigins }));
  app.use((req, res, next) => {
    const traceId =
      parseTraceparent(req.header('traceparent')) ??
      req.header('x-trace-id') ??
      newTraceId();
    req.traceId = traceId;
    res.setHeader('x-trace-id', traceId);
    runWithTrace(traceId, () => next());
  });

  for (const raw of opts.rawRoutes ?? []) {
    app.use(raw.path, express.raw({ type: '*/*', limit: '32mb' }), asyncHandler(raw.handler));
  }

  app.use(express.json({ limit: '32mb' }));

  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      if (req.path === '/health' || req.path === '/ready') return;
      logger.info(
        { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started },
        'http request'
      );
    });
    next();
  });

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', service: opts.name, traceId: req.traceId });
  });

  app.get('/ready', async (_req, res) => {
    try {
      const ok = opts.ready ? await opts.ready() : true;
      res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  if (opts.pool) app.use(traceRouter(opts.pool, opts.name));
  app.use(opts.routes);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof AppError) {
      res.status(error.status).json({
        error: { code: error.code, message: error.message, details: error.details },
      });
      return;
    }
    const anyError = error as { type?: string; message?: string };
    if (anyError?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'BAD_JSON', message: 'Invalid JSON body' } });
      return;
    }
    logger.error({ err: error }, 'unhandled request error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });

  return app;
}

export function startHttp(app: Express, port: number, name: string): { close: () => Promise<void> } {
  const server = app.listen(port, () => {
    logger.info({ service: name, port }, 'http listening');
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
