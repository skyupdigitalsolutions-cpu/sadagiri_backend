import { Queue, Worker, type JobsOptions } from 'bullmq';
import { env } from '../config/env';
import { newRedisConnection } from '../config/redis';
import { logger } from '../common/logger';

/**
 * Background jobs. With REDIS_URL: BullMQ (persistent, shared by all API processes).
 * Without: an in-process runner with the same retry rules; jobs are lost if the process stops,
 * which is acceptable only in development.
 *
 * Job data must not contain patient details (spec); keep payloads to ids and what the job must send.
 */
export interface JobTypes {
  'sms.send': { to: string; template: 'otp' | 'welcome'; params: Record<string, string>; language: string };
  /** Publish pending outbox_events (infra/outbox/publisher.ts). */
  'outbox.publish': Record<string, never>;
  /** Visit reminders and missed visits (modules/visits/visit-sweep.ts), once a minute. */
  'visits.sweep': Record<string, never>;
  /** Push one stored notification to the recipient's devices (infra/push/push.ts). */
  /** Sent one after another in this order (emergencies: admins first, then the doctor). */
  'push.send': { notificationIds: string[] };
  /** Delete uploads nobody claimed within 24 h (modules/uploads/upload-cleanup.ts), hourly. */
  'uploads.cleanup': Record<string, never>;
  /** Delete sign-in location checks older than 90 days (modules/login-location), daily. */
  'loginLocation.cleanup': Record<string, never>;
}
export type JobName = keyof JobTypes;
type Handler<N extends JobName> = (data: JobTypes[N]) => Promise<void>;

const QUEUE = 'fc-default';
const DEFAULTS = { attempts: 3, backoffMs: 2_000 };
/**
 * Per-job overrides. sms.send runs once (the MSG91 provider retries itself, MSG91_MAX_ATTEMPTS) and is removed
 * from Redis whatever the outcome, so OTPs and temporary passwords never sit in a failed-jobs list.
 */
const JOB_OPTIONS: Partial<Record<JobName, JobsOptions>> = {
  'sms.send': { attempts: 1, removeOnComplete: true, removeOnFail: true },
};
const handlers = new Map<JobName, Handler<JobName>>();

export function registerJob<N extends JobName>(name: N, handler: Handler<N>): void {
  handlers.set(name, handler as Handler<JobName>);
}

let queue: Queue | undefined;
let worker: Worker | undefined;

async function runInProcess(name: JobName, data: unknown, attempts: number, attempt = 1): Promise<void> {
  const handler = handlers.get(name);
  if (!handler) {
    logger.error({ job: name }, 'no handler registered for job');
    return;
  }
  try {
    await handler(data as JobTypes[JobName]);
  } catch (err) {
    if (attempt >= attempts) {
      logger.error({ err, job: name, attempt }, 'job failed permanently');
      return;
    }
    const delay = DEFAULTS.backoffMs * 2 ** (attempt - 1);
    logger.warn({ err, job: name, attempt, retryInMs: delay }, 'job failed, retrying');
    setTimeout(() => void runInProcess(name, data, attempts, attempt + 1), delay).unref();
  }
}

export async function enqueue<N extends JobName>(name: N, data: JobTypes[N], opts: JobsOptions = {}): Promise<void> {
  const options: JobsOptions = {
    attempts: DEFAULTS.attempts,
    backoff: { type: 'exponential', delay: DEFAULTS.backoffMs },
    removeOnComplete: true,
    removeOnFail: { age: 24 * 3600 },
    ...JOB_OPTIONS[name],
    ...opts,
  };
  if (!env.REDIS_URL) {
    setImmediate(() => void runInProcess(name, data, options.attempts ?? DEFAULTS.attempts));
    return;
  }
  queue ??= new Queue(QUEUE, { connection: newRedisConnection() });
  await queue.add(name, data, options);
}

/** Starts the BullMQ worker (no-op without Redis: the in-process runner needs none). */
export function startWorkers(): void {
  if (!env.REDIS_URL || worker) return;
  worker = new Worker(
    QUEUE,
    async (job) => {
      const handler = handlers.get(job.name as JobName);
      if (!handler) throw new Error(`No handler for job ${job.name}`);
      await handler(job.data as JobTypes[JobName]);
    },
    { connection: newRedisConnection(), concurrency: 5 },
  );
  worker.on('failed', (job, err) => logger.error({ err, job: job?.name, attempts: job?.attemptsMade }, 'job failed'));
}

export async function stopWorkers(): Promise<void> {
  await worker?.close();
  await queue?.close();
  worker = undefined;
  queue = undefined;
}
