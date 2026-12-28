import type { Db, Tx } from '../../config/database';

type Client = Db | Tx;

/** Who notifications go to, with the preferences the notices read. */
export const recipients = {
  /** Active admins and super admins. */
  admins(db: Client) {
    return db.user.findMany({ where: { role: { in: ['admin', 'super_admin'] }, accountStatus: 'active' }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, role: true, notificationPreferences: true } });
  },

  /** Family members of the patient with an active link and an active account. */
  family(db: Client, patientId: string) {
    return db.user.findMany({
      where: { role: 'family', accountStatus: 'active', familyLinks: { some: { patientId, status: 'active' } } },
      select: { id: true, notificationPreferences: true },
    });
  },

  /** The patient's current doctor (first assigned, active), or null. */
  async doctor(db: Client, patientId: string) {
    const a = await db.patientAssignment.findFirst({
      where: { patientId, unassignedAt: null, role: 'doctor', staff: { accountStatus: 'active' } },
      orderBy: { assignedAt: 'asc' },
      select: { staff: { select: { id: true, name: true, role: true } } },
    });
    return a?.staff ?? null;
  },
};
