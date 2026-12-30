import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import { env } from './config/env';
import { getDb } from './config/database';
import { getRedis } from './config/redis';
import { logger } from './common/logger';
import { isShuttingDown } from './common/lifecycle';
import { requestContext } from './common/middleware/request-context';
import { clientIpFromHeader } from './common/middleware/client-ip';
import { apiRateLimit } from './common/middleware/rate-limit';
import { errorHandler, notFoundHandler } from './common/middleware/error-handler';
import { buildApiRouter } from './routes';
import { FILES_ROUTE } from './infra/storage/local-storage';
import { filesRouter } from './modules/uploads/files.route';
import { appVersionGate } from './modules/app-config/app-version';
import type { MountedEndpoint } from './common/contract-router';

export const API_PREFIX = '/api/v1';

export interface App {
  app: Express;
  /** Contract endpoints mounted under /api/v1 (used by the route test). */
  endpoints: readonly MountedEndpoint[];
}

export function createApp(): App {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('query parser', 'extended');

  // Behind a proxy that overwrites one client-IP header (Railway: x-real-ip), req.ip comes from it.
  if (env.CLIENT_IP_HEADER) app.use(clientIpFromHeader(env.CLIENT_IP_HEADER));
  app.use(requestContext);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'info' : 'debug'),
      serializers: {
        // Signed file links are bearer tokens: never logged.
        req: (req: { id: string; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url.replace(/^\/api\/files\/[^?]+/, '/api/files/[token]') }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      autoLogging: { ignore: (req) => req.url === '/health' },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      exposedHeaders: ['x-request-id', 'Retry-After', 'Idempotent-Replayed'],
      allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-ID', 'Accept-Language', 'Idempotency-Key', 'X-Platform', 'X-App-Version'],
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  /**
   * Readiness for the load balancer and the container health check (outside /api/v1: not part of the app
   * contract): 200 only when the database answers; 503 while the database is down or the process is draining.
   */
  app.get('/health', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isShuttingDown()) {
      res.status(503).json({ status: 'shutting_down' });
      return;
    }
    // A hung connection counts as down after 3 s (the container health check gives up at 5 s).
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'down'>((resolve) => {
      timer = setTimeout(() => resolve('down'), 3_000);
    });
    const db = await Promise.race([
      getDb()
        .$queryRaw`SELECT 1`.then(() => 'up' as const)
        .catch(() => 'down' as const),
      timeout,
    ]);
    clearTimeout(timer);
    const redis = getRedis();
    const redisStatus = redis ? (redis.status === 'ready' ? 'up' : 'down') : 'not_configured';
    res.status(db === 'up' ? 200 : 503).json({ status: db === 'up' ? 'ok' : 'degraded', db, redis: redisStatus });
  });

  const api = buildApiRouter();
  // Signed file links (local storage driver). Not under /api/v1: the token, not a session, authorises them.
  app.use(FILES_ROUTE, apiRateLimit, filesRouter());
  app.use(API_PREFIX, apiRateLimit, appVersionGate, api.router);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return { app, endpoints: api.endpoints() };
}
