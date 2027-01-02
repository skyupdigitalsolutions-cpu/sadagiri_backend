import { createServer } from 'node:http';
import { env } from './config/env';
import { disconnectDb } from './config/database';
import { disconnectRedis } from './config/redis';
import { logger } from './common/logger';
import { markShuttingDown } from './common/lifecycle';
import { createApp } from './app';
import { attachRealtime, closeRealtime } from './realtime/gateway';
import { startWorkers, stopWorkers } from './jobs/queue';
import './infra/sms/sms'; // registers the sms.send job
import './infra/push/push'; // registers the push.send job
import { startVisitSweep, stopVisitSweep } from './modules/visits/visit-sweep';
import { startUploadCleanup, stopUploadCleanup } from './modules/uploads/upload-cleanup';
import { startLoginLocationCleanup, stopLoginLocationCleanup } from './modules/login-location/login-location-cleanup';
import { getStorage } from './infra/storage/storage';

const { app, endpoints } = createApp();
const server = createServer(app);
attachRealtime(server);
startWorkers();

server.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      env: env.NODE_ENV,
      appEnv: env.APP_ENV ?? null,
      clientIp: env.CLIENT_IP_HEADER ? `header ${env.CLIENT_IP_HEADER}` : `trust proxy ${env.TRUST_PROXY}`,
      redis: env.REDIS_URL ? 'on' : 'off (in-memory fallbacks)',
      storage: getStorage().driver,
      sms: env.SMS_PROVIDER,
      push: env.PUSH_PROVIDER,
      endpoints: endpoints.length,
    },
    `Family Connect API listening on port ${env.PORT} (/api/v1)`,
  );
  startVisitSweep();
  startUploadCleanup();
  startLoginLocationCleanup();
});

/**
 * Graceful shutdown (SIGTERM from Docker/the platform, SIGINT locally):
 * 1. /health turns 503 and the timers stop, so no new work is scheduled here;
 * 2. the HTTP server stops accepting connections; idle keep-alive connections close at once;
 * 3. Socket.IO disconnects its clients (which also lets the HTTP server finish closing);
 * 4. in-flight requests finish, then the job worker finishes its running jobs;
 * 5. Redis and the database disconnect, and the process exits 0.
 * Anything still running after SHUTDOWN_TIMEOUT_SECONDS is cut off with exit code 1.
 */
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  markShuttingDown();
  logger.info({ signal }, 'shutting down');
  const force = setTimeout(() => {
    logger.error({ timeoutSeconds: env.SHUTDOWN_TIMEOUT_SECONDS }, 'shutdown timed out; exiting');
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_SECONDS * 1000).unref();

  stopVisitSweep();
  stopUploadCleanup();
  stopLoginLocationCleanup();
  const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  await closeRealtime().catch((err: unknown) => logger.warn({ err }, 'realtime close failed'));
  await httpClosed;
  await stopWorkers().catch((err: unknown) => logger.warn({ err }, 'worker close failed'));
  await disconnectRedis();
  await disconnectDb();
  clearTimeout(force);
  logger.info('shutdown complete');
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled promise rejection'));
