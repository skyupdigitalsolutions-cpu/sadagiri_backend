import type { Db, Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import type { DevicePlatform, ProfileChangeField } from '../../generated/prisma/enums';
import { storedFileSelect } from '../../infra/storage/storage';

type Client = Db | Tx;

export const pendingChangeSelect = { id: true, field: true, value: true, uploadId: true, status: true, requestedAt: true } as const;

export const usersRepository = {
  findFamilyProfile(db: Client, userId: string) {
    return db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        mobile: true,
        email: true,
        accountStatus: true,
        approvedAt: true,
        createdAt: true,
        familyLinks: {
          where: { status: 'active' },
          take: 1,
          select: { relationship: true, linkedAt: true, patient: { select: { id: true, name: true } } },
        },
      },
    });
  },

  findStaffProfile(db: Client, userId: string) {
    return db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        role: true,
        mobile: true,
        addressStreet: true,
        approvedAt: true,
        governmentIdType: true,
        governmentIdLast4: true,
        qualification: true,
        experience: true,
        specialisation: true,
        registrationNumber: true,
        clinic: true,
        trustedPrescriber: true,
        photoUpload: { select: storedFileSelect },
        profileChanges: { where: { status: 'pending' }, orderBy: { requestedAt: 'desc' }, take: 1, select: pendingChangeSelect },
      },
    });
  },

  /** Profile stats: completed visits this month, approved care updates, currently assigned patients. */
  async staffStats(db: Client, userId: string, monthStart: Date, nextMonthStart: Date) {
    const [visitsThisMonth, updatesApproved, patients] = await Promise.all([
      db.visit.count({ where: { caretakerId: userId, status: 'completed', date: { gte: monthStart, lt: nextMonthStart } } }),
      db.careUpdate.count({ where: { caretakerId: userId, status: 'approved', kind: 'visit' } }),
      db.patientAssignment.count({ where: { staffId: userId, unassignedAt: null } }),
    ]);
    return { visitsThisMonth, updatesApproved, patients };
  },

  findPreferences(db: Client, userId: string) {
    return db.user.findUnique({ where: { id: userId }, select: { notificationPreferences: true } });
  },

  savePreferences(db: Client, userId: string, prefs: Prisma.InputJsonValue) {
    return db.user.update({ where: { id: userId }, data: { notificationPreferences: prefs }, select: { notificationPreferences: true } });
  },

  findNameAndEmail(db: Client, userId: string) {
    return db.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  },

  emailUsedByOther(db: Client, email: string, userId: string) {
    return db.user.count({ where: { email, id: { not: userId } } });
  },

  updateNameAndEmail(tx: Tx, userId: string, data: { name: string; email: string | null }) {
    return tx.user.update({ where: { id: userId }, data: { ...data, version: { increment: 1 } }, select: { name: true, email: true } });
  },

  mobileUsedByOther(db: Client, mobile: string, userId: string) {
    return db.user.count({ where: { mobile, id: { not: userId } } });
  },

  /** One open request per user: an older pending one is closed as superseded. */
  supersedePending(tx: Tx, userId: string) {
    return tx.profileChangeRequest.updateMany({
      where: { userId, status: 'pending' },
      data: { status: 'rejected', reviewedAt: new Date(), reason: 'Superseded by a newer request' },
    });
  },

  createChangeRequest(tx: Tx, data: { userId: string; field: ProfileChangeField; value: string; uploadId: string | null }) {
    return tx.profileChangeRequest.create({ data, select: pendingChangeSelect });
  },

  /** Register a device for push: upsert by token (a token that moved to another account follows the new user). */
  upsertDevice(db: Client, userId: string, d: { token: string; platform: DevicePlatform; deviceName: string | null; appVersion: string }) {
    return db.deviceToken.upsert({
      where: { token: d.token },
      create: { userId, ...d },
      update: { userId, platform: d.platform, deviceName: d.deviceName, appVersion: d.appVersion, lastSeenAt: new Date() },
      select: { id: true },
    });
  },

  /** Only the caller's own device rows are removed. */
  deleteDevice(db: Client, userId: string, token: string) {
    return db.deviceToken.deleteMany({ where: { userId, token } });
  },
};
