import type { Db, Tx } from '../../config/database';
import type { Relationship } from '../../generated/prisma/enums';
import { NOT_REJECTED } from '../accounts/identity';

type Client = Db | Tx;

export const registrationRepository = {
  /** Availability checks: a rejected account does not hold its identifiers (it is reused on the next registration). */
  async mobileTaken(db: Client, mobile: string): Promise<boolean> {
    return (await db.user.count({ where: { mobile, ...NOT_REJECTED } })) > 0;
  },
  async emailTaken(db: Client, email: string): Promise<boolean> {
    return (await db.user.count({ where: { email, ...NOT_REJECTED } })) > 0;
  },
  async registrationNumberTaken(db: Client, registrationNumber: string): Promise<boolean> {
    return (await db.user.count({ where: { registrationNumber, ...NOT_REJECTED } })) > 0;
  },

  /** The patient a family member asks for, and whether someone already holds or requested the one family slot. */
  findPatientForRequest(db: Client, patientId: string) {
    return db.patient.findUnique({
      where: { id: patientId },
      select: { id: true, name: true, status: true, _count: { select: { familyLinks: { where: { status: { in: ['pending', 'active'] } } } } } },
    });
  },

  createFamilyLink(tx: Tx, data: { patientId: string; familyUserId: string; relationship: Relationship; relationshipProofUploadId: string }) {
    return tx.familyLink.create({ data: { ...data, status: 'pending' }, select: { id: true } });
  },

  /** Self-registered accounts only (admin-created ones are not "registrations"). */
  findSelfRegistration(db: Client, mobile: string) {
    return db.user.findFirst({
      where: { mobile, createdById: null, role: { in: ['caretaker', 'nurse', 'doctor', 'family'] } },
      select: {
        name: true,
        role: true,
        accountStatus: true,
        createdAt: true,
        updatedAt: true,
        approvedAt: true,
        rejectionReason: true,
        familyLinks: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { status: true, linkedAt: true, rejectionReason: true, patient: { select: { name: true } } },
        },
      },
    });
  },
};
