import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { AdminUser } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import { authOf, metaOf, type AuthContext, type RequestMeta } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { notFound } from '../../common/errors';
import { pagination, sendData, sendPage } from '../../common/http';
import { accountMobileSchema } from '../../common/schemas';
import { parse } from '../../common/validation';
import type { Prisma } from '../../generated/prisma/client';
import { hashPassword } from '../auth/password';
import { ADMIN_FORM_FIELDS, explainUniqueViolation, planIdentity, saveAccount, type Identity } from '../accounts/identity';
import { generatePassword, sendWelcomeSms } from '../accounts/new-account';
import { DEFAULT_ADMIN_PREFERENCES } from '../users/preferences';

/** /admin-users (super_admin only, from the registry). A small module: schemas, service and routes together. */

const nameRegex = /^[\p{L}][\p{L}\s.'-]*$/u;
const inviteBody = z.object({
  fullName: z.string({ message: 'required' }).trim().min(2, 'staff.name').max(100, 'staff.name').regex(nameRegex, 'staff.name'),
  mobile: accountMobileSchema,
  email: z.string({ message: 'required' }).trim().toLowerCase().max(254, 'email.invalid').email('email.invalid'),
  role: z.enum(['admin', 'super_admin'], { message: 'VALIDATION_ERROR' }),
});
const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

const adminSelect = { id: true, name: true, role: true, mobile: true, email: true, accountStatus: true, lastActiveAt: true, lastLoginAt: true } as const satisfies Prisma.UserSelect;
type AdminRow = Prisma.UserGetPayload<{ select: typeof adminSelect }>;

function toAdminUser(row: AdminRow): AdminUser {
  const last = row.lastActiveAt ?? row.lastLoginAt;
  return {
    _id: row.id,
    fullName: row.name,
    role: row.role === 'super_admin' ? 'super_admin' : 'admin',
    mobile: row.mobile,
    email: row.email ?? '',
    accountStatus: row.accountStatus,
    lastActiveAt: last?.toISOString() ?? null,
  };
}

const ADMIN_ROLES = { in: ['super_admin', 'admin'] as Array<'super_admin' | 'admin'> };

export const adminUsersService = {
  async list(page: number, limit: number) {
    const db = getDb();
    const [rows, total] = await Promise.all([
      db.user.findMany({ where: { role: ADMIN_ROLES }, orderBy: [{ role: 'asc' }, { name: 'asc' }], skip: (page - 1) * limit, take: limit, select: adminSelect }),
      db.user.count({ where: { role: ADMIN_ROLES } }),
    ]);
    return { items: rows.map(toAdminUser), pagination: pagination(page, limit, total) };
  },

  /** A new admin is active at once; the temporary password goes by SMS (no email delivery yet). */
  async invite(auth: AuthContext, input: z.output<typeof inviteBody>, meta: RequestMeta): Promise<AdminUser> {
    const db = getDb();
    const identity: Identity = { mobile: input.mobile, email: input.email };
    const fields = { ...ADMIN_FORM_FIELDS, email: ['email', 'register.emailTaken'] as [string, string] };
    const plan = await planIdentity(db, identity, fields);
    const password = generatePassword();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    const saved = await explainUniqueViolation(db, identity, fields, () =>
      db.$transaction(async (tx) => {
        const account = await saveAccount(tx, plan, {
          name: input.fullName,
          mobile: input.mobile,
          email: input.email,
          passwordHash,
          role: input.role,
          accountStatus: 'active',
          createdById: auth.userId,
          approvedById: auth.userId,
          approvedAt: now,
          notificationPreferences: { ...DEFAULT_ADMIN_PREFERENCES },
          language: 'en',
        });
        await writeAudit(
          tx,
          { action: 'create', resource: 'user', resourceId: account.id, resourceLabel: input.fullName, performedById: auth.userId, changes: { role: input.role, accountStatus: 'active', ...(account.reused ? { reusedRejectedAccount: true } : {}) } },
          meta,
        );
        return account;
      }),
    );

    sendWelcomeSms(input.mobile, input.fullName, password);
    const row = await db.user.findUnique({ where: { id: saved.id }, select: adminSelect });
    if (!row) throw notFound();
    return toAdminUser(row);
  },
};

const list: RequestHandler = async (req, res) => {
  const { page, limit } = parse(listQuery, req.query);
  const { items, pagination: p } = await adminUsersService.list(page, limit);
  sendPage(res, items, p);
};

const invite: RequestHandler = async (req, res) => {
  sendData(res, await adminUsersService.invite(authOf(req), parse(inviteBody, req.body), metaOf(req)), 201);
};

export function registerAdminUserRoutes(api: ContractRouter): void {
  api.get('/admin-users', list).post('/admin-users', invite);
}
