import type { VisitStatus } from '@fc/contracts';
import type { Tx } from '../../config/database';
import { formatIstDate, formatIstTime } from '../../common/utils/ist';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';

/**
 * Realtime events and notifications for visits (docs/api/realtime.md; texts from the spec's notification
 * tables). Everything is written in the caller's transaction and published by the outbox.
 */

export interface VisitFacts {
  id: string;
  patientId: string;
  patientName: string;
  staffId: string;
  staffName: string;
  start: Date;
  end: Date;
}

/** visit:* events go to the staff member, the patient's family room and the admins. */
const visitRooms = (v: VisitFacts) => [rooms.user(v.staffId), rooms.patientFamily(v.patientId), rooms.admins];
const aggregate = (v: VisitFacts) => ({ type: 'visit', id: v.id });
const when = (v: VisitFacts) => `${formatIstTime(v.start)}–${formatIstTime(v.end)}`;

const REPEAT_TEXT = { daily: 'every day', weekdays: 'on weekdays', weekly: 'every week' } as const;
export type Repeat = { frequency: keyof typeof REPEAT_TEXT; until: Date; count: number } | null;

export async function visitScheduled(tx: Tx, v: VisitFacts, repeat: Repeat, familyIds: readonly string[]): Promise<void> {
  await addEvent(tx, 'visit:scheduled', { to: visitRooms(v), data: { visitId: v.id, patientId: v.patientId }, aggregate: aggregate(v) });
  const series = repeat ? `Repeats ${REPEAT_TEXT[repeat.frequency]} until ${formatIstDate(repeat.until)} (${repeat.count} visits).` : '';
  await notify(tx, {
    recipientId: v.staffId,
    type: 'visit_scheduled',
    title: `New visit scheduled: ${v.patientName} on ${formatIstDate(v.start)} at ${formatIstTime(v.start)}`,
    body: series || `${when(v)}`,
    link: `visit/${v.id}`,
    metadata: { visitId: v.id },
  });
  for (const familyId of familyIds) {
    await notify(tx, {
      recipientId: familyId,
      type: 'visit_scheduled',
      title: `New visit scheduled for ${v.patientName} on ${formatIstDate(v.start)}`,
      body: `${v.staffName}, ${when(v)}.${series ? ` ${series}` : ''}`,
      link: '/visits',
      metadata: { visitId: v.id },
    });
  }
}

export async function visitCancelled(tx: Tx, v: VisitFacts, reason: string, familyIds: readonly string[]): Promise<void> {
  await addEvent(tx, 'visit:cancelled', { to: visitRooms(v), data: { visitId: v.id, patientId: v.patientId }, aggregate: aggregate(v) });
  await notify(tx, {
    recipientId: v.staffId,
    type: 'visit_cancelled',
    title: `Visit cancelled: ${v.patientName} on ${formatIstDate(v.start)} at ${formatIstTime(v.start)}`,
    body: `Reason: ${reason}`,
    link: 'visits',
    metadata: { visitId: v.id },
  });
  for (const familyId of familyIds) {
    await notify(tx, {
      recipientId: familyId,
      type: 'visit_cancelled',
      title: `Visit cancelled for ${v.patientName} on ${formatIstDate(v.start)}`,
      body: `The scheduled visit has been cancelled. Reason: ${reason}. Contact the care team for details.`,
      link: '/visits',
      metadata: { visitId: v.id },
    });
  }
}

export async function visitStatusChanged(tx: Tx, v: VisitFacts, status: VisitStatus): Promise<void> {
  await addEvent(tx, 'visit:status-changed', { to: visitRooms(v), data: { visitId: v.id, patientId: v.patientId, status }, aggregate: aggregate(v) });
}

export async function visitCompleted(tx: Tx, v: VisitFacts, checkOutAt: Date, familyIds: readonly string[]): Promise<void> {
  await visitStatusChanged(tx, v, 'completed');
  for (const familyId of familyIds) {
    await notify(tx, {
      recipientId: familyId,
      type: 'visit_completed',
      title: `Today’s visit with ${v.patientName} is complete`,
      body: `${v.staffName} checked out at ${formatIstTime(checkOutAt)}.`,
      link: '/visits',
      metadata: { visitId: v.id },
    });
  }
}

export async function visitReminder(tx: Tx, v: VisitFacts, area: string): Promise<void> {
  await notify(tx, {
    recipientId: v.staffId,
    type: 'visit_reminder',
    title: `Reminder: Visit with ${v.patientName} in 1 hour`,
    body: `${formatIstTime(v.start)}${area ? ` · ${area}` : ''}`,
    link: `visit/${v.id}`,
    metadata: { visitId: v.id },
  });
}

/** Missed: the caretaker and the admins who want missed-visit notifications. */
export async function visitMissed(tx: Tx, v: VisitFacts, adminIds: readonly string[]): Promise<void> {
  await visitStatusChanged(tx, v, 'missed');
  const title = `Missed visit: ${v.patientName} at ${formatIstTime(v.start)} — please update`;
  const body = `${formatIstDate(v.start)} · ${v.staffName}`;
  await notify(tx, { recipientId: v.staffId, type: 'visit_missed', title, body, link: `visit/${v.id}`, metadata: { visitId: v.id } });
  for (const adminId of adminIds) await notify(tx, { recipientId: adminId, type: 'visit_missed', title, body, link: '/scheduling', metadata: { visitId: v.id } });
}

/** A new current assignment changes who looks after the patient. */
export async function careTeamChanged(tx: Tx, patientId: string, assignmentId: string): Promise<void> {
  await addEvent(tx, 'care-team:changed', { to: [rooms.patientFamily(patientId)], data: { patientId }, aggregate: { type: 'patient_assignment', id: assignmentId } });
}
