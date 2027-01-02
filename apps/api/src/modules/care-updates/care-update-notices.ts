import type { CareUpdateKind, Severity } from '@fc/contracts';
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
  /** task: one care plan task sent on its own (ADR 0017); `task` is its title (admins and the caretaker only). */
  kind: CareUpdateKind;
  task?: string;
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

/**
 * care-update:submitted → admins only; care_update_submitted to admins with newSubmissions on. A task update says
 * "<caretaker> completed a task for <patient>" with the task's name in the body.
 */
export async function careUpdateSubmitted(tx: Tx, u: CareUpdateFacts, admins: readonly Recipient[], opts: { resubmitted: boolean; concern: Severity | null }): Promise<void> {
  await addEvent(tx, 'care-update:submitted', {
    to: [rooms.admins],
    data: { careUpdateId: u.id, kind: u.kind, patientId: u.patientId, patientName: u.patientName, caretakerName: u.caretakerName },
    aggregate: aggregate(u),
  });
  const task = u.kind === 'task';
  const state = opts.resubmitted ? 'Corrected and resubmitted' : 'Pending your review';
  const body = task ? `${u.task ?? 'Task'} · ${state}` : `${state}${opts.concern ? ` · includes ${SEVERITY_TEXT[opts.concern]} concern` : ''}`;
  for (const a of admins) {
    if (!readPreferences(a.notificationPreferences, DEFAULT_ADMIN_PREFERENCES).newSubmissions) continue;
    await notify(tx, {
      recipientId: a.id,
      type: 'care_update_submitted',
      title: task ? `${u.caretakerName} completed a task for ${u.patientName}` : `New care update from ${u.caretakerName} for ${u.patientName}`,
      body,
      link: `/approvals?id=${u.id}`,
      metadata: { careUpdateId: u.id },
    });
  }
}

/**
 * care-update:approved → admins, the caretaker and the patient's family room. The caretaker is told about a visit
 * report (an approved task only updates their screen, through the event); family members with careUpdates on get
 * the spec's "New care update available for [Patient Name]" ("New care update for …" for a task, never its name).
 */
export async function careUpdateApproved(tx: Tx, u: CareUpdateFacts, family: readonly Recipient[]): Promise<void> {
  const task = u.kind === 'task';
  await addEvent(tx, 'care-update:approved', {
    to: [rooms.admins, rooms.user(u.caretakerId), rooms.patientFamily(u.patientId)],
    data: { careUpdateId: u.id, kind: u.kind, patientId: u.patientId, patientName: u.patientName },
    aggregate: aggregate(u),
  });
  if (!task) {
    await notify(tx, {
      recipientId: u.caretakerId,
      type: 'care_update_approved',
      title: `Your care update for ${u.patientName} has been approved`,
      body: 'It is now visible to the family.',
      link: `submission/${u.id}`,
      metadata: { careUpdateId: u.id },
    });
  }
  for (const f of family) {
    if (!readPreferences(f.notificationPreferences, DEFAULT_FAMILY_PREFERENCES).careUpdates) continue;
    await notify(tx, {
      recipientId: f.id,
      type: 'care_update_approved',
      title: task ? `New care update for ${u.patientName}` : `New care update available for ${u.patientName}`,
      body: task ? 'A care task has been approved and is ready to view.' : 'A visit update has been approved and is ready to view.',
      link: `/care-timeline?update=${u.id}`,
      metadata: { careUpdateId: u.id },
    });
  }
}

/** care-update:rejected → admins and the caretaker only, never the family. The caretaker sees the reason. */
export async function careUpdateRejected(tx: Tx, u: CareUpdateFacts, reason: string): Promise<void> {
  await addEvent(tx, 'care-update:rejected', {
    to: [rooms.admins, rooms.user(u.caretakerId)],
    data: { careUpdateId: u.id, kind: u.kind, patientId: u.patientId, patientName: u.patientName, reason },
    aggregate: aggregate(u),
  });
  await notify(tx, {
    recipientId: u.caretakerId,
    type: 'care_update_rejected',
    title: u.kind === 'task' ? `Task “${u.task ?? ''}” for ${u.patientName} needs changes — tap to view feedback` : `Your care update for ${u.patientName} needs changes — tap to view feedback`,
    body: reason.length > 300 ? `${reason.slice(0, 297)}…` : reason,
    link: `submission/${u.id}`,
    metadata: { careUpdateId: u.id },
  });
}
