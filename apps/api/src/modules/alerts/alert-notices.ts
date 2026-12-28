import type { AlertStatus, Severity, UserRole } from '@fc/contracts';
import type { Tx } from '../../config/database';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';

/**
 * Realtime events and notifications for alerts (docs/api/realtime.md). Alert events go to admins and the
 * patient's care team only, **never a family room**: families see a concern only as part of an approved care
 * update.
 */
export interface AlertFacts {
  id: string;
  reference: string;
  source: 'concern' | 'emergency';
  patientId: string;
  patientName: string;
  severity: Severity;
  title: string;
  reportedById: string;
}
export interface Person {
  id: string;
  name: string;
  role: UserRole;
}

const ADMIN_ROLES: readonly UserRole[] = ['admin', 'super_admin'];
const isAdmin = (role: UserRole) => ADMIN_ROLES.includes(role);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const aggregate = (a: AlertFacts) => ({ type: 'alert', id: a.id });

/**
 * An emergency: alert:new to admins and the patient's staff room, then emergency_reported to every admin first
 * and the patient's doctor second ("admin and doctor, in that order"). Notifications are created in that order,
 * so the outbox, and the push job it queues, deliver them in that order too. Emergencies are pushed whatever
 * the recipients' preferences (push.ts leaves emergency_reported out of the preference map).
 */
export async function emergencyReported(tx: Tx, a: AlertFacts, reporter: Person, description: string, admins: readonly Person[], doctor: Person | null): Promise<Person[]> {
  await addEvent(tx, 'alert:new', {
    to: [rooms.admins, rooms.patientStaff(a.patientId)],
    data: { alertId: a.id, patientId: a.patientId, patientName: a.patientName, source: 'emergency', severity: a.severity, title: a.title },
    aggregate: aggregate(a),
  });
  const body = `${a.reference} · ${reporter.name}: ${clip(description, 200)}`;
  const notified: Person[] = [];
  for (const admin of admins) {
    if (admin.id === reporter.id) continue;
    await notify(tx, { recipientId: admin.id, type: 'emergency_reported', title: `Emergency for ${a.patientName}`, body, link: '/alerts', metadata: { alertId: a.id, reference: a.reference } });
    notified.push(admin);
  }
  if (doctor && doctor.id !== reporter.id) {
    await notify(tx, { recipientId: doctor.id, type: 'emergency_reported', title: `Emergency for ${a.patientName}`, body, link: `emergency/${a.id}`, metadata: { alertId: a.id, reference: a.reference } });
    notified.push(doctor);
  }
  return notified;
}

/** alert:status-changed → admins, the patient's staff room and the assignee (never the family room). */
export async function alertStatusChanged(tx: Tx, a: AlertFacts, status: AlertStatus, assigneeId: string | null): Promise<void> {
  await addEvent(tx, 'alert:status-changed', {
    to: [rooms.admins, rooms.patientStaff(a.patientId), ...(assigneeId ? [rooms.user(assigneeId)] : [])],
    data: { alertId: a.id, patientId: a.patientId, status },
    aggregate: aggregate(a),
  });
}

/**
 * Assigned: emergency_assigned to the assignee (unless the admin assigned it to themselves). For an emergency
 * the reporter is told who is handling it too (care-mobile's mock: "{name} is handling the emergency for {patient}").
 */
export async function alertAssigned(tx: Tx, a: AlertFacts, assignee: Person, opts: { actorId: string; assigneeCanOpen: boolean; note: string | undefined }): Promise<void> {
  const { assigneeCanOpen, note } = opts;
  if (assignee.id !== opts.actorId) {
    await notify(tx, {
      recipientId: assignee.id,
      type: 'emergency_assigned',
      title: `Assigned to you: ${a.title} — ${a.patientName}`,
      body: note ? `${a.reference} · ${clip(note, 200)}` : a.reference,
      link: isAdmin(assignee.role) ? '/alerts' : assigneeCanOpen ? `emergency/${a.id}` : 'alerts',
      metadata: { alertId: a.id, reference: a.reference },
    });
  }
  if (a.source === 'emergency' && assignee.id !== a.reportedById) {
    await notify(tx, {
      recipientId: a.reportedById,
      type: 'emergency_assigned',
      title: `${assignee.name} is handling the emergency for ${a.patientName}`,
      body: `${a.reference} · stay with the patient, they may call you`,
      link: `emergency/${a.id}`,
      metadata: { alertId: a.id, reference: a.reference },
    });
  }
}

/** Resolved: concern_resolved to the person who reported it, with how it was resolved. */
export async function alertResolved(tx: Tx, a: AlertFacts, resolutionNotes: string, resolverId: string): Promise<void> {
  if (a.reportedById === resolverId) return;
  await notify(tx, {
    recipientId: a.reportedById,
    type: 'concern_resolved',
    title: `${a.source === 'emergency' ? 'Emergency' : 'Concern'} resolved — ${a.patientName}`,
    body: clip(resolutionNotes, 300),
    link: `emergency/${a.id}`,
    metadata: { alertId: a.id, reference: a.reference },
  });
}
