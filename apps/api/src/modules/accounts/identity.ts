import type { Db, Tx } from '../../config/database';
import { AppError, isUniqueViolation } from '../../common/errors';
import type { Prisma } from '../../generated/prisma/client';

type Client = Db | Tx;

/** The unique identity fields of a new account. */
export interface Identity {
  mobile: string;
  email?: string | null;
  govIdHash?: string | null;
  registrationNumber?: string | null;
}

/** Where each duplicate is reported: request field and validation key (they differ between forms). */
export interface IdentityFields {
  mobile: [field: string, key: string];
  email: [field: string, key: string];
  govId: [field: string, key: string];
  registrationNumber: [field: string, key: string];
}

/** Self-registration forms (family web/mobile, care app). */
export const REGISTER_FIELDS = (govIdField: string): IdentityFields => ({
  mobile: ['mobile', 'register.mobileTaken'],
  email: ['email', 'register.emailTaken'],
  govId: [govIdField, 'register.idTaken'],
  registrationNumber: ['registrationNumber', 'DUPLICATE_REGISTRATION'],
});

/** Admin forms (add care team member, add family member, invite admin). */
export const ADMIN_FORM_FIELDS: IdentityFields = {
  mobile: ['mobile', 'mobile.taken'],
  email: ['email', 'register.emailTaken'],
  govId: ['govIdNumber', 'register.idTaken'],
  registrationNumber: ['registrationNumber', 'DUPLICATE_REGISTRATION'],
};

interface Holder {
  id: string;
  accountStatus: string;
  mobile: string;
  email: string | null;
  governmentIdHash: string | null;
  registrationNumber: string | null;
}

/** A rejected account does not hold its identifiers: it is reused (or released) by the next person. */
export const NOT_REJECTED = { NOT: { accountStatus: 'rejected' as const } };

function holders(db: Client, id: Identity): Promise<Holder[]> {
  const or: Prisma.UserWhereInput[] = [{ mobile: id.mobile }];
  if (id.email) or.push({ email: id.email });
  if (id.govIdHash) or.push({ governmentIdHash: id.govIdHash });
  if (id.registrationNumber) or.push({ registrationNumber: id.registrationNumber });
  return db.user.findMany({
    where: { OR: or },
    select: { id: true, accountStatus: true, mobile: true, email: true, governmentIdHash: true, registrationNumber: true },
  });
}

function duplicateError(id: Identity, h: Holder, fields: IdentityFields): AppError {
  const fail = (code: 'DUPLICATE_MOBILE' | 'DUPLICATE_EMAIL' | 'DUPLICATE_ID' | 'DUPLICATE_REGISTRATION', [field, key]: [string, string], message: string) =>
    new AppError(code, message, { fieldErrors: { [field]: key } });
  if (h.mobile === id.mobile) return fail('DUPLICATE_MOBILE', fields.mobile, 'This mobile number is already registered');
  if (id.email && h.email === id.email) return fail('DUPLICATE_EMAIL', fields.email, 'This email is already registered');
  if (id.govIdHash && h.governmentIdHash === id.govIdHash) return fail('DUPLICATE_ID', fields.govId, 'This ID number is already registered in the system');
  return fail('DUPLICATE_REGISTRATION', fields.registrationNumber, 'This registration number is already registered');
}

/** Fields compared in this order, so the error is the one the form shows first. */
const PRIORITY = (id: Identity, h: Holder) =>
  h.mobile === id.mobile ? 0 : id.email && h.email === id.email ? 1 : id.govIdHash && h.governmentIdHash === id.govIdHash ? 2 : 3;

export interface IdentityPlan {
  /** A rejected account whose row the new account takes over (same mobile if there is one). */
  reuse: Holder | null;
  /** Other rejected accounts holding one of the identifiers: those identifiers are cleared from them. */
  release: Holder[];
}

/**
 * Checks the identity against existing accounts. Any live account (pending, active, deactivated, locked)
 * holding one of the identifiers → the specific DUPLICATE_* error. Rejected accounts never block: the
 * first is reused, the rest give up the identifiers they share with the new account.
 */
export async function planIdentity(db: Client, id: Identity, fields: IdentityFields): Promise<IdentityPlan> {
  const found = (await holders(db, id)).sort((a, b) => PRIORITY(id, a) - PRIORITY(id, b));
  const live = found.find((h) => h.accountStatus !== 'rejected');
  if (live) throw duplicateError(id, live, fields);
  const [reuse = null, ...release] = found;
  return { reuse, release };
}

/** Columns reset when a rejected account's row is reused, so nothing of the earlier application survives. */
const FRESH_ROW = {
  email: null,
  designation: null,
  specialisation: null,
  registrationNumber: null,
  qualification: null,
  experience: null,
  clinic: null,
  trustedPrescriber: false,
  onLeaveUntil: null,
  governmentIdType: null,
  governmentIdEncrypted: null,
  governmentIdLast4: null,
  governmentIdHash: null,
  governmentIdUploadId: null,
  photoUploadId: null,
  addressStreet: null,
  addressCity: null,
  addressState: null,
  addressPincode: null,
  notificationPreferences: {},
  language: 'en',
  loginAttempts: 0,
  lockUntil: null,
  lastLoginAt: null,
  lastActiveAt: null,
  passwordChangedAt: null,
  createdById: null,
  approvedById: null,
  approvedAt: null,
  rejectionReason: null,
} satisfies Prisma.UserUncheckedUpdateInput;

export interface SavedAccount {
  id: string;
  name: string;
  createdAt: Date;
  /** The row of a rejected account was reused (audit it). */
  reused: boolean;
}

/**
 * Creates the account, or takes over the rejected account's row: every detail is replaced, `created_at`
 * restarts (it is the application date the apps show), old notifications and devices are dropped.
 * Audit rows keep pointing at the same id, so the history of the earlier application stays.
 */
export async function saveAccount(tx: Tx, plan: IdentityPlan, data: Prisma.UserUncheckedCreateInput): Promise<SavedAccount> {
  for (const other of plan.release) {
    await tx.user.updateMany({
      where: { id: other.id, accountStatus: 'rejected' },
      data: {
        ...(data.email && other.email === data.email ? { email: null } : {}),
        ...(data.governmentIdHash && other.governmentIdHash === data.governmentIdHash
          ? { governmentIdHash: null, governmentIdEncrypted: null, governmentIdLast4: null, governmentIdType: null }
          : {}),
        ...(data.registrationNumber && other.registrationNumber === data.registrationNumber ? { registrationNumber: null } : {}),
      },
    });
  }

  if (!plan.reuse) {
    const created = await tx.user.create({ data, select: { id: true, name: true, createdAt: true } });
    return { ...created, reused: false };
  }

  const id = plan.reuse.id;
  const { id: _ignored, ...fields } = data;
  const now = new Date();
  const { count } = await tx.user.updateMany({
    where: { id, accountStatus: 'rejected' },
    data: { ...FRESH_ROW, ...fields, createdAt: now, version: { increment: 1 } } as Prisma.UserUncheckedUpdateManyInput,
  });
  // Someone else reused or changed it in the meantime.
  if (count !== 1) throw new AppError('CONFLICT', 'This account changed while it was being saved. Please try again');
  await tx.notification.deleteMany({ where: { recipientId: id } });
  await tx.deviceToken.deleteMany({ where: { userId: id } });
  await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: now } });
  return { id, name: data.name, createdAt: now, reused: true };
}

/**
 * Runs the write; if a concurrent request took one of the identifiers after the check, the unique index
 * fires and the check is re-run to give the specific error.
 */
export async function explainUniqueViolation<T>(db: Client, id: Identity, fields: IdentityFields, write: () => Promise<T>, other?: () => Promise<AppError | null>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const again = await planIdentity(db, id, fields).then(
      () => null,
      (e: unknown) => (e instanceof AppError ? e : null),
    );
    throw again ?? (await other?.()) ?? new AppError('CONFLICT', 'This conflicts with an existing record');
  }
}
