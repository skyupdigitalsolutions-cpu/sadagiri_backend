import { getDb, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { logger } from '../../common/logger';
import type { AccountStatus, Role } from '../../generated/prisma/enums';
import { addEvent } from '../../infra/outbox/outbox';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { rooms } from '../../realtime/rooms';
import { authRepository } from '../auth/auth.repository';
import { markSessionsRevoked } from '../auth/session-revocation';
import { notify } from '../notifications/notify';
import { accountDocuments } from './account-documents';

/**
 * Status changes of care team and family accounts by an admin (approve, reject, deactivate, reactivate,
 * unlink). Each is a command with a role check (registry), a current-state check, a compare-and-set
 * update, an audit record, notifications and realtime events written to the outbox in the same transaction.
 */
export type AccountKind = 'staff' | 'family';
const KIND_ROLES: Record<AccountKind, Role[]> = { staff: ['caretaker', 'nurse', 'doctor'], family: ['family'] };

interface Target {
  id: string;
  name: string;
  role: Role;
  accountStatus: AccountStatus;
  /** Family: the current request or link (pending or active), newest first. */
  familyLinks: Array<{ id: string; status: string; patientId: string; patient: { name: string } }>;
}

async function load(tx: Tx, kind: AccountKind, id: string): Promise<Target> {
  const row = await tx.user.findFirst({
    where: { id, role: { in: KIND_ROLES[kind] } },
    select: {
      id: true,
      name: true,
      role: true,
      accountStatus: true,
      familyLinks: {
        where: { status: { in: ['pending', 'active'] } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, patientId: true, patient: { select: { name: true } } },
      },
    },
  });
  if (!row) throw notFound();
  return row;
}

const alreadyProcessed = (status: string) =>
  new AppError('ALREADY_PROCESSED', 'This registration was already reviewed', { details: { status } });
const familyLimit = () => new AppError('FAMILY_LIMIT_REACHED', 'This patient already has a linked family member');

/** Sessions ended inside a transaction become effective (blacklist, socket backstop) once it commits. */
async function afterCommit(revoked: string[], reason: 'deactivated' | 'access_revoked'): Promise<void> {
  await markSessionsRevoked(revoked, reason);
  requestOutboxPublish();
}

export const accountLifecycle = {
  /**
   * pending_approval → active. Family: the pending link becomes the patient's active family link.
   * DOCUMENTS_MISSING when a self-registered applicant's required document is missing (account-documents.ts).
   */
  async approve(auth: AuthContext, kind: AccountKind, id: string, meta: RequestMeta): Promise<{ status: 'active' }> {
    try {
      await getDb().$transaction(async (tx) => {
        const t = await load(tx, kind, id);
        if (t.accountStatus !== 'pending_approval') throw alreadyProcessed(t.accountStatus);
        // Self-registered applicants are approved only with their required documents on file.
        await accountDocuments.assertComplete(tx, kind, id);
        const now = new Date();

        let patientName: string | null = null;
        if (kind === 'family') {
          const link = t.familyLinks.find((l) => l.status === 'pending');
          if (!link) throw new AppError('CONFLICT', 'This request has no pending patient link');
          // One active family member per patient (the partial unique index also enforces it).
          const taken = await tx.familyLink.count({ where: { patientId: link.patientId, status: 'active', NOT: { id: link.id } } });
          if (taken > 0) throw familyLimit();
          const { count } = await tx.familyLink.updateMany({ where: { id: link.id, status: 'pending' }, data: { status: 'active', linkedAt: now, approvedById: auth.userId } });
          if (count !== 1) throw alreadyProcessed('active');
          patientName = link.patient.name;
        }

        const { count } = await tx.user.updateMany({
          where: { id, accountStatus: 'pending_approval' },
          data: { accountStatus: 'active', approvedAt: now, approvedById: auth.userId, rejectionReason: null, version: { increment: 1 } },
        });
        if (count !== 1) throw alreadyProcessed('active');

        await writeAudit(tx, { action: 'approve', resource: 'user', resourceId: id, resourceLabel: t.name, performedById: auth.userId, changes: { accountStatus: { from: 'pending_approval', to: 'active' }, role: t.role } }, meta);
        await notify(tx, {
          recipientId: id,
          type: 'account_approved',
          title: 'Account approved',
          body: patientName ? `You can now sign in and follow ${patientName}’s care` : 'You can now sign in',
        });
      });
    } catch (err) {
      if (kind === 'family' && isUniqueViolation(err)) throw familyLimit();
      throw err;
    }
    requestOutboxPublish();
    logger.info({ userId: id, by: auth.userId }, 'account approved');
    return { status: 'active' };
  },

  /** pending_approval → rejected, with the reason (shown to the applicant). The identifiers become free again. */
  async reject(auth: AuthContext, kind: AccountKind, id: string, reason: string, meta: RequestMeta): Promise<{ status: 'rejected' }> {
    await getDb().$transaction(async (tx) => {
      const t = await load(tx, kind, id);
      if (t.accountStatus !== 'pending_approval') throw alreadyProcessed(t.accountStatus);
      const { count } = await tx.user.updateMany({
        where: { id, accountStatus: 'pending_approval' },
        data: { accountStatus: 'rejected', rejectionReason: reason, approvedAt: null, approvedById: null, version: { increment: 1 } },
      });
      if (count !== 1) throw alreadyProcessed('rejected');
      if (kind === 'family') {
        await tx.familyLink.updateMany({ where: { familyUserId: id, status: 'pending' }, data: { status: 'rejected', rejectionReason: reason } });
      }
      await writeAudit(tx, { action: 'reject', resource: 'user', resourceId: id, resourceLabel: t.name, performedById: auth.userId, changes: { accountStatus: { from: 'pending_approval', to: 'rejected' }, reason } }, meta);
      await notify(tx, { recipientId: id, type: 'account_rejected', title: 'Registration not approved', body: reason });
    });
    requestOutboxPublish();
    logger.info({ userId: id, by: auth.userId }, 'account rejected');
    return { status: 'rejected' };
  },

  /** active (or locked) → deactivated: every session ends and the apps sign out (account:deactivated). */
  async deactivate(auth: AuthContext, kind: AccountKind, id: string, meta: RequestMeta): Promise<{ status: 'deactivated' }> {
    const revoked = await getDb().$transaction(async (tx) => {
      const t = await load(tx, kind, id);
      if (t.accountStatus === 'deactivated') return null; // already done: same answer, nothing to record
      if (t.accountStatus !== 'active' && t.accountStatus !== 'locked') {
        throw new AppError('CONFLICT', 'Only active accounts can be deactivated', { details: { status: t.accountStatus } });
      }
      const { count } = await tx.user.updateMany({
        where: { id, accountStatus: { in: ['active', 'locked'] } },
        data: { accountStatus: 'deactivated', lockUntil: null, version: { increment: 1 } },
      });
      if (count !== 1) throw new AppError('CONFLICT', 'This account changed in the meantime. Refresh and try again');
      const ended = await authRepository.revokeSessions(tx, id);
      await addEvent(tx, 'account:deactivated', { to: [rooms.user(id)], data: {}, aggregate: { type: 'user', id }, then: 'disconnect' });
      await writeAudit(tx, { action: 'status_change', resource: 'user', resourceId: id, resourceLabel: t.name, performedById: auth.userId, changes: { accountStatus: { from: t.accountStatus, to: 'deactivated' }, sessionsEnded: ended.length } }, meta);
      return ended;
    });
    if (revoked) {
      await afterCommit(revoked, 'deactivated');
      logger.info({ userId: id, by: auth.userId, sessions: revoked.length }, 'account deactivated');
    }
    return { status: 'deactivated' };
  },

  /** deactivated → active. Sign-in attempts start from zero. */
  async reactivate(auth: AuthContext, kind: AccountKind, id: string, meta: RequestMeta): Promise<{ status: 'active' }> {
    await getDb().$transaction(async (tx) => {
      const t = await load(tx, kind, id);
      if (t.accountStatus === 'active') return;
      if (t.accountStatus !== 'deactivated') throw new AppError('CONFLICT', 'Only deactivated accounts can be reactivated', { details: { status: t.accountStatus } });
      const { count } = await tx.user.updateMany({
        where: { id, accountStatus: 'deactivated' },
        data: { accountStatus: 'active', loginAttempts: 0, lockUntil: null, version: { increment: 1 } },
      });
      if (count !== 1) throw new AppError('CONFLICT', 'This account changed in the meantime. Refresh and try again');
      await writeAudit(tx, { action: 'status_change', resource: 'user', resourceId: id, resourceLabel: t.name, performedById: auth.userId, changes: { accountStatus: { from: 'deactivated', to: 'active' } } }, meta);
    });
    return { status: 'active' };
  },

  /**
   * Removes the family member's link to the patient (the patient can then have a new family member).
   * Their sessions end with ACCESS_REVOKED and the family apps get family:access-revoked.
   */
  async unlink(auth: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    const revoked = await getDb().$transaction(async (tx) => {
      const t = await load(tx, 'family', id);
      const link = t.familyLinks[0];
      if (!link) throw notFound('This family member is not linked to a patient');
      const { count } = await tx.familyLink.updateMany({ where: { id: link.id, status: link.status as 'pending' | 'active' }, data: { status: 'removed', removedAt: new Date() } });
      if (count !== 1) throw new AppError('CONFLICT', 'This link changed in the meantime. Refresh and try again');
      const ended = await authRepository.revokeSessions(tx, id);
      await addEvent(tx, 'family:access-revoked', { to: [rooms.user(id)], data: { patientId: link.patientId }, aggregate: { type: 'family_link', id: link.id }, then: 'disconnect' });
      await notify(tx, {
        recipientId: id,
        type: 'access_removed',
        title: 'Access removed',
        body: `Your access to ${link.patient.name}’s records has been removed. Please contact the care team if you have questions`,
      });
      await writeAudit(tx, { action: 'delete', resource: 'user', resourceId: id, resourceLabel: t.name, performedById: auth.userId, changes: { familyLink: { patientId: link.patientId, from: link.status, to: 'removed' }, sessionsEnded: ended.length } }, meta);
      return ended;
    });
    await afterCommit(revoked, 'access_revoked');
    logger.info({ userId: id, by: auth.userId }, 'family member unlinked');
  },
};
