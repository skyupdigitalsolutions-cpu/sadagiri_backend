import { logger } from '../../common/logger';
import { enqueue, registerJob } from '../../jobs/queue';
import { loginLocationService } from './login-location.service';

/** Deletes sign-in location checks older than 90 days (ADR 0016). Daily; one run per day across processes. */
const EVERY_MS = 24 * 3_600_000;

registerJob('loginLocation.cleanup', async () => {
  const deleted = await loginLocationService.cleanup();
  if (deleted) logger.info({ deleted }, 'old sign-in location checks removed');
});

let timer: NodeJS.Timeout | undefined;
const tick = () => {
  enqueue('loginLocation.cleanup', {}, { jobId: `login-location-cleanup-${Math.floor(Date.now() / EVERY_MS)}` }).catch((err: unknown) =>
    logger.warn({ err }, 'could not queue the sign-in location cleanup'),
  );
};

export function startLoginLocationCleanup(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, EVERY_MS).unref();
}

export function stopLoginLocationCleanup(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
