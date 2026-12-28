import type { Severity } from '@fc/contracts';
import type { Tx } from '../../config/database';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';

const IST_OFFSET_MS = 5.5 * 3_600_000;

/**
 * alerts.reference: "CN-2612-0001" (concern) / "EM-2612-0001" (emergency). The number comes from
 * alert_reference_seq (prisma/sql/before.sql), shared by both kinds, so references never collide; YYMM is the
 * IST month the alert was raised in.
 */
export async function nextAlertReference(tx: Tx, prefix: 'CN' | 'EM', now = new Date()): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ n: bigint | number }>>`SELECT nextval('alert_reference_seq') AS n`;
  const n = rows[0]?.n;
  if (n === undefined) throw new Error('alert_reference_seq returned no value');
  const ist = new Date(now.getTime() + IST_OFFSET_MS).toISOString();
  return `${prefix}-${ist.slice(2, 4)}${ist.slice(5, 7)}-${String(n).padStart(4, '0')}`;
}

/** "Concern: <first line of the description>", within alerts.title (200). */
export function concernTitle(description: string): string {
  const first = description.trim().split(/\r?\n/)[0] ?? '';
  const text = first.length > 120 ? `${first.slice(0, 117).trimEnd()}…` : first;
  return `Concern: ${text}`;
}

export interface ConcernFacts {
  careUpdateId: string;
  visitId: string | null;
  patientId: string;
  patientName: string;
  reporterId: string;
  reporterName: string;
  severity: Severity;
  description: string;
}

/**
 * A concern flagged in a care update becomes an open alert straight away (it is not held for the update's
 * approval: admins and the care team must see it now). alert:new goes to role:admin and the patient's staff
 * room, never the family room (the update is not approved yet). Critical concerns also notify the patient's
 * doctor.
 */
export async function raiseConcernAlert(tx: Tx, c: ConcernFacts, doctorId: string | null): Promise<{ id: string; reference: string }> {
  const reference = await nextAlertReference(tx, 'CN');
  const title = concernTitle(c.description);
  const alert = await tx.alert.create({
    data: {
      reference,
      source: 'concern',
      patientId: c.patientId,
      careUpdateId: c.careUpdateId,
      visitId: c.visitId,
      severity: c.severity,
      title,
      description: c.description,
      reportedById: c.reporterId,
    },
    select: { id: true },
  });
  await tx.alertEvent.create({ data: { alertId: alert.id, action: 'reported', actorId: c.reporterId, status: 'open' } });
  await addEvent(tx, 'alert:new', {
    to: [rooms.admins, rooms.patientStaff(c.patientId)],
    data: { alertId: alert.id, patientId: c.patientId, patientName: c.patientName, source: 'concern', severity: c.severity, title },
    aggregate: { type: 'alert', id: alert.id },
  });
  if (c.severity === 'critical' && doctorId && doctorId !== c.reporterId) {
    await notify(tx, {
      recipientId: doctorId,
      type: 'concern_raised',
      title: `Critical concern for ${c.patientName}`,
      body: `Reported by ${c.reporterName}: ${c.description.length > 200 ? `${c.description.slice(0, 197)}…` : c.description}`,
      link: 'alerts',
      metadata: { alertId: alert.id, reference },
    });
  }
  return { id: alert.id, reference };
}
