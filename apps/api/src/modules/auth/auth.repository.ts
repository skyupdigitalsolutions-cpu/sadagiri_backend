import type { Db, Tx } from '../../config/database';
import type { AccountStatus, DevicePlatform } from '../../generated/prisma/enums';
import { storedFileSelect } from '../../infra/storage/storage';

type Client = Db | Tx;

/** Fields needed to build a SessionUser. */
export const sessionUserSelect = {
  id: true,
  name: true,
  role: true,
  mobile: true,
  email: true,
  accountStatus: true,
  photoUpload: { select: storedFileSelect },
  familyLinks: {
    where: { status: 'active' as const },
    select: { patient: { select: { id: true, name: true } } },
    take: 1,
  },
} as const;

export const authRepository = {
  findByMobileForLogin(db: Client, mobile: string) {
    return db.user.findUnique({
      where: { mobile },
      select: { ...sessionUserSelect, passwordHash: true, loginAttempts: true, lockUntil: true },
    });
  },

  findByMobile(db: Client, mobile: string) {
    return db.user.findUnique({ where: { mobile }, select: { id: true, accountStatus: true } });
  },

  findWithPassword(db: Client, userId: string) {
    return db.user.findUnique({ where: { id: userId }, select: { id: true, name: true, role: true, accountStatus: true, passwordHash: true } });
  },

  findSessionUser(db: Client, userId: string) {
    return db.user.findUnique({ where: { id: userId }, select: sessionUserSelect });
  },

  /** Atomic increment so parallel wrong attempts are all counted. Returns the new count. */
  async incrementLoginAttempts(db: Client, userId: string): Promise<number> {
    const u = await db.user.update({ where: { id: userId }, data: { loginAttempts: { increment: 1 } }, select: { loginAttempts: true } });
    return u.loginAttempts;
  },

  lock(db: Client, userId: string, until: Date, setLockedStatus: boolean) {
    return db.user.update({
      where: { id: userId },
      data: { lockUntil: until, loginAttempts: 0, ...(setLockedStatus ? { accountStatus: 'locked' as AccountStatus } : {}) },
    });
  },

  recordLogin(db: Client, userId: string, opts: { unlock: boolean; newPasswordHash?: string }) {
    const now = new Date();
    return db.user.update({
      where: { id: userId },
      data: {
        loginAttempts: 0,
        lockUntil: null,
        lastLoginAt: now,
        lastActiveAt: now,
        ...(opts.unlock ? { accountStatus: 'active' as AccountStatus } : {}),
        ...(opts.newPasswordHash ? { passwordHash: opts.newPasswordHash } : {}),
      },
      select: { id: true },
    });
  },

  setPassword(db: Client, userId: string, passwordHash: string, opts: { unlock: boolean }) {
    return db.user.update({
      where: { id: userId },
      data: {
        passwordHash,
        passwordChangedAt: new Date(),
        loginAttempts: 0,
        lockUntil: null,
        ...(opts.unlock ? { accountStatus: 'active' as AccountStatus } : {}),
      },
      select: { id: true },
    });
  },

  /* ---------- Sessions ---------- */

  createSession(
    db: Client,
    data: { id: string; userId: string; refreshTokenHash: string; platform: DevicePlatform; userAgent: string | null; ipAddress: string | null; rememberMe: boolean; expiresAt: Date; locationCheckedOn?: Date | null },
  ) {
    return db.session.create({ data, select: { id: true } });
  },

  findSession(db: Client, sessionId: string) {
    return db.session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        userId: true,
        refreshTokenHash: true,
        rememberMe: true,
        lastUsedAt: true,
        expiresAt: true,
        revokedAt: true,
        locationCheckedOn: true,
        user: { select: { role: true, accountStatus: true } },
      },
    });
  },

  /** Compare-and-swap on the current hash: of two refreshes racing with the same token, one wins. */
  async rotateSession(db: Client, sessionId: string, fromHash: string, toHash: string, expiresAt: Date, ipAddress: string | null, locationCheckedOn?: Date | null): Promise<boolean> {
    const { count } = await db.session.updateMany({
      where: { id: sessionId, refreshTokenHash: fromHash, revokedAt: null },
      data: { refreshTokenHash: toHash, lastUsedAt: new Date(), expiresAt, ipAddress, ...(locationCheckedOn ? { locationCheckedOn } : {}) },
    });
    return count === 1;
  },

  /** Revokes the user's live sessions (optionally only some, or all but one). Returns the ids revoked. */
  async revokeSessions(db: Client, userId: string, opts: { only?: readonly string[]; except?: string } = {}): Promise<string[]> {
    const where = {
      userId,
      revokedAt: null,
      ...(opts.only ? { id: { in: [...opts.only] } } : {}),
      ...(opts.except ? { NOT: { id: opts.except } } : {}),
    };
    const live = await db.session.findMany({ where, select: { id: true } });
    if (live.length === 0) return [];
    const ids = live.map((s) => s.id);
    await db.session.updateMany({ where: { id: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
    return ids;
  },
};
