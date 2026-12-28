import type { Severity } from '@fc/contracts';
import type { Tx } from '../../config/database';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';
import { DEFAULT_ADMIN_PREFERENCES, DEFAULT_FAMILY_PREFERENCES, readPreferences } from '../users/preferences';

/**
 * Realtime events and notifications for care updates (docs/api/realtime.md). The approval gate lives here as
 * much as in the queries: nothing about a care update reaches a family room or a family member until it is
 * approved, and a rejection (with its reason) only ever goes to admins and the submitting staff member.
 */
export interface CareUpdateFacts {
  id: string;
  patientId: string;
  patientName: string;
  caretakerId: string;
  caretakerName: string;
}
export interface Recipient {
  id: string;
  notificationPreferences: unknown;
}

const aggregate = (u: CareUpdateFacts) => ({ type: 'care_update', id: u.id });
const SEVERITY_TEXT: Record<Severity, string> = { low: 'a low', medium: 'a medium', high: 'a high', critical: 'a critical' };

/** care-update:submitted → admins only; care_update_submitted to admins with newSubmissions on. */
export async function careUpdateSubmitted(tx: Tx, u: CareUpdateFacts, admins: readonly Recipient[], opts: { resubmitted: boolean; concern: Severity | null }): Promise<void> {
  await addEvent(tx, 'care-update:submitted', {
    to: [rooms.admins],
    data: { careUpdateId: u.id, patientId: u.patientId, patientName: u.patientName, caretakerName: u.caretakerName },
    aggregate: aggregate(u),
  });
  const body = `${opts.resubmitted ? 'Corrected and resubmitted' : 'Pending your review'}${opts.concern ? ` · includes ${SEVERITY_TEXT[opts.concern]} concern` : ''}`;
  for (const a of admins) {
    if (!readPreferences(a.notificationPreferences, DEFAULT_ADMIN_PREFERENCES).newSubmissions) continue;
    await notify(tx, {
      recipientId: a.id,
      type: 'care_update_submitted',
      title: `New care update from ${u.caretakerName} for ${u.patientName}`,
      body,
      link: `/approvals?id=${u.id}`,
      metadata: { careUpdateId: u.id },
    });
  }
}

/**
 * care-update:approved → admins, the caretaker and the patient's family room. The caretaker is told; family
 * members with careUpdates on get the spec's "New care update available for [Patient Name]".
 */
export async function careUpdateApproved(tx: Tx, u: CareUpdateFacts, family: readonly Recipient[]): Promise<void> {
  await addEvent(tx, 'care-update:approved', {
    to: [rooms.admins, rooms.user(u.caretakerId), rooms.patientFamily(u.patientId)],
    data: { careUpdateId: u.id, patientId: u.patientId, patientName: u.patientName },
    aggregate: aggregate(u),
  });
  await notify(tx, {
    recipientId: u.caretakerId,
    type: 'care_update_approved',
    title: `Your care update for ${u.patientName} has been approved`,
    body: 'It is now visible to the family.',
    link: `submission/${u.id}`,
    metadata: { careUpdateId: u.id },
  });
  for (const f of family) {
    if (!readPreferences(f.notificationPreferences, DEFAULT_FAMILY_PREFERENCES).careUpdates) continue;
    await notify(tx, {
      recipientId: f.id,
      type: 'care_update_approved',
      title: `New care update available for ${u.patientName}`,
      body: 'A visit update has been approved and is ready to view.',
      link: `/care-timeline?update=${u.id}`,
      metadata: { careUpdateId: u.id },
    });
  }
}

/** care-update:rejected → admins and the caretaker only, never the family. The caretaker sees the reason. */
export async function careUpdateRejected(tx: Tx, u: CareUpdateFacts, reason: string): Promise<void> {
  await addEvent(tx, 'care-update:rejected', {
    to: [rooms.admins, rooms.user(u.caretakerId)],
    data: { careUpdateId: u.id, patientId: u.patientId, patientName: u.patientName, reason },
    aggregate: aggregate(u),
  });
  await notify(tx, {
    recipientId: u.caretakerId,
    type: 'care_update_rejected',
    title: `Your care update for ${u.patientName} needs changes — tap to view feedback`,
    body: reason.length > 300 ? `${reason.slice(0, 297)}…` : reason,
    link: `submission/${u.id}`,
    metadata: { careUpdateId: u.id },
  });
}
