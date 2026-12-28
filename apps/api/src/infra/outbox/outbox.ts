import type { ServerEvents } from '@fc/contracts';
import type { Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';

/** Events that go through the outbox (`user:typing` is relayed directly and never stored). */
export type OutboxEventName = Exclude<keyof ServerEvents, 'user:typing'>;
/** The payload minus what the publisher adds (`eventId` from the row, `at` = when the change happened). */
export type OutboxData<K extends OutboxEventName> = Omit<ServerEvents[K], 'eventId' | 'at'>;

/** What is stored in `outbox_events.payload`. */
export interface OutboxPayload {
  /** Socket.IO rooms, decided when the change is made (realtime.md "Sent to"). */
  to: string[];
  data: Record<string, unknown>;
  /** After emitting, disconnect the sockets in `to` (account:deactivated, family:access-revoked). */
  then?: 'disconnect';
}

export interface OutboxEvent<K extends OutboxEventName> {
  to: readonly string[];
  data: OutboxData<K>;
  /** The changed row, for tracing (`aggregate_type`, `aggregate_id`). */
  aggregate: { type: string; id: string };
  then?: 'disconnect';
}

/**
 * Records a realtime event in the same transaction as the change it announces (transactional outbox):
 * the event exists exactly when the change is committed. The publisher (publisher.ts) emits it afterwards.
 * Call `requestOutboxPublish()` once the transaction has committed to publish without waiting for the sweep.
 */
export async function addEvent<K extends OutboxEventName>(tx: Tx, name: K, event: OutboxEvent<K>): Promise<void> {
  const payload: OutboxPayload = { to: [...new Set(event.to)], data: event.data as Record<string, unknown>, ...(event.then ? { then: event.then } : {}) };
  await tx.outboxEvent.create({
    data: {
      aggregateType: event.aggregate.type,
      aggregateId: event.aggregate.id,
      eventType: name,
      payload: payload as unknown as Prisma.InputJsonObject,
    },
  });
}
