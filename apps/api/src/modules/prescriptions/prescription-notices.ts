import type { Tx } from '../../config/database';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';
import { DEFAULT_ADMIN_PREFERENCES, DEFAULT_FAMILY_PREFERENCES, readPreferences } from '../users/preferences';
import type { Recipient } from '../care-updates/care-update-notices';

/**
 * Realtime events and notifications for prescriptions (docs/api/realtime.md). The same gate as care updates:
 * nothing reaches the family room or a family member until the prescription is approved (or published directly
 * by an admin or a trusted prescriber); a rejection and its reason go to the doctor only.
 */
export interface PrescriptionFacts {
  id: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
}

const aggregate = (p: PrescriptionFacts) => ({ type: 'prescription', id: p.id });
const drName = (name: string) => (/^dr\.?\s/i.test(name) ? name : `Dr. ${name}`);

/** prescription:submitted → admins; prescription_submitted to admins with the prescriptions preference on. */
export async function prescriptionSubmitted(tx: Tx, p: PrescriptionFacts, admins: readonly Recipient[], opts: { resubmitted: boolean }): Promise<void> {
  await addEvent(tx, 'prescription:submitted', { to: [rooms.admins], data: { prescriptionId: p.id, patientId: p.patientId }, aggregate: aggregate(p) });
  for (const a of admins) {
    if (!readPreferences(a.notificationPreferences, DEFAULT_ADMIN_PREFERENCES).prescriptions) continue;
    await notify(tx, {
      recipientId: a.id,
      type: 'prescription_submitted',
      title: `New prescription from ${drName(p.doctorName)} for ${p.patientName}`,
      body: opts.resubmitted ? 'Corrected and resubmitted' : 'Pending your review',
      link: '/prescriptions',
      metadata: { prescriptionId: p.id },
    });
  }
}

/**
 * prescription:approved → the doctor and the patient's family room. Family members with the prescriptions
 * preference on get the spec's "New prescription" / "Dr. {doctor} issued a prescription". The doctor is told
 * only when an admin approved their upload (`notifyDoctor`), not when it was published directly.
 */
export async function prescriptionApproved(tx: Tx, p: PrescriptionFacts, family: readonly Recipient[], opts: { notifyDoctor: boolean }): Promise<void> {
  await addEvent(tx, 'prescription:approved', { to: [rooms.user(p.doctorId), rooms.patientFamily(p.patientId)], data: { prescriptionId: p.id, patientId: p.patientId }, aggregate: aggregate(p) });
  if (opts.notifyDoctor) {
    await notify(tx, {
      recipientId: p.doctorId,
      type: 'prescription_approved',
      title: `Your prescription for ${p.patientName} has been approved`,
      body: 'It is now visible to the family.',
      link: 'prescriptions',
      metadata: { prescriptionId: p.id },
    });
  }
  for (const f of family) {
    if (!readPreferences(f.notificationPreferences, DEFAULT_FAMILY_PREFERENCES).prescriptions) continue;
    await notify(tx, {
      recipientId: f.id,
      type: 'prescription_approved',
      title: 'New prescription',
      body: `${drName(p.doctorName)} issued a prescription`,
      link: '/prescriptions',
      metadata: { prescriptionId: p.id },
    });
  }
}

/** prescription:rejected → the doctor only, with the reason. Never the family. */
export async function prescriptionRejected(tx: Tx, p: PrescriptionFacts, reason: string): Promise<void> {
  await addEvent(tx, 'prescription:rejected', { to: [rooms.user(p.doctorId)], data: { prescriptionId: p.id, patientId: p.patientId, reason }, aggregate: aggregate(p) });
  await notify(tx, {
    recipientId: p.doctorId,
    type: 'prescription_rejected',
    title: `Your prescription for ${p.patientName} needs correction`,
    body: reason.length > 300 ? `${reason.slice(0, 297)}…` : reason,
    link: 'prescriptions',
    metadata: { prescriptionId: p.id },
  });
}
