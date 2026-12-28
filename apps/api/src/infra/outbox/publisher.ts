import { getDb } from '../../config/database';
import { logger } from '../../common/logger';
import { enqueue, registerJob } from '../../jobs/queue';
import type { OutboxPayload } from './outbox';

/**
 * Publishes outbox_events to Socket.IO. Runs as the `outbox.publish` job: BullMQ with REDIS_URL, the
 * in-process runner without. Rows are claimed with FOR UPDATE SKIP LOCKED, so several API processes can
 * publish at once without sending an event twice; the Redis adapter delivers it to sockets on every process.
 * A row whose emit fails is retried on the next run, up to MAX_ATTEMPTS.
 */
export type OutboxEmitter = (to: readonly string[], event: string, payload: Record<string, unknown>, then?: 'disconnect') => void;

const BATCH = 100;
const MAX_ATTEMPTS = 10;
const SWEEP_MS = 5_000;
/** Events whose contract payload has no `at` (they carry their own timestamps). */
const NO_AT = new Set(['notification:new', 'message:new']);

let emitter: OutboxEmitter | null = null;
let sweep: NodeJS.Timeout | undefined;
let running = false;
let again = false;

/** Set by the realtime gateway once Socket.IO is attached. Without it nothing is published (tests, scripts). */
export function setOutboxEmitter(e: OutboxEmitter | null): void {
  emitter = e;
}

interface Row {
  id: bigint;
  event_id: string;
  event_type: string;
  payload: OutboxPayload;
  created_at: Date;
}

async function publishBatch(emit: OutboxEmitter): Promise<number> {
  return getDb().$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Row[]>`
      SELECT id, event_id, event_type, payload, created_at FROM outbox_events
      WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}
      ORDER BY id LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED`;
    const done: bigint[] = [];
    const failed: bigint[] = [];
    const pushes: string[] = [];
    for (const row of rows) {
      try {
        const payload = { ...row.payload.data, eventId: row.event_id, ...(NO_AT.has(row.event_type) ? {} : { at: row.created_at.toISOString() }) };
        emit(row.payload.to, row.event_type, payload, row.payload.then);
        done.push(row.id);
        if (row.event_type === 'notification:new' && typeof row.payload.data._id === 'string') pushes.push(row.payload.data._id);
      } catch (err) {
        logger.error({ err, eventId: row.event_id, event: row.event_type }, 'outbox emit failed');
        failed.push(row.id);
      }
    }
    if (done.length) await tx.outboxEvent.updateMany({ where: { id: { in: done } }, data: { publishedAt: new Date(), attempts: { increment: 1 } } });
    if (failed.length) await tx.outboxEvent.updateMany({ where: { id: { in: failed } }, data: { attempts: { increment: 1 } } });
    if (pushes.length) pushAfterEmit(pushes);
    return rows.length;
  });
}

/** Publishes everything pending. Overlapping calls in one process collapse into one extra run. */
export async function publishPending(): Promise<void> {
  const emit = emitter;
  if (!emit) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      while ((await publishBatch(emit)) === BATCH);
    } while (again);
  } finally {
    running = false;
  }
}

/**
 * Stored notifications were announced: push them to the recipients' devices too (infra/push/push.ts). One job
 * per batch, in outbox order, so pushes go out in the order the notifications were created (an emergency:
 * admins first, then the doctor).
 */
function pushAfterEmit(notificationIds: string[]): void {
  enqueue('push.send', { notificationIds }).catch((err: unknown) => logger.warn({ err, notificationIds }, 'could not queue push'));
}

registerJob('outbox.publish', async () => publishPending());

/** Call after a transaction that added events has committed. Never throws (the sweep is the fallback). */
export function requestOutboxPublish(): void {
  if (!emitter) return;
  enqueue('outbox.publish', {}, { jobId: 'outbox-publish' }).catch((err: unknown) => logger.warn({ err }, 'could not queue outbox publish'));
}

/** Periodic sweep for events whose immediate publish was missed (crash, emit failure, other process). */
export function startOutboxSweep(): void {
  sweep ??= setInterval(requestOutboxPublish, SWEEP_MS).unref();
}

export function stopOutboxSweep(): void {
  if (sweep) clearInterval(sweep);
  sweep = undefined;
}
