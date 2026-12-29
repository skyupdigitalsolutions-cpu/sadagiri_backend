import type { FamilyMember, FamilyMemberDetail, Pagination, SignedUrl } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { sortOf } from '../../common/schemas';
import { govIdColumns, govIdHash, normalizeGovId } from '../../common/utils/gov-id';
import type { GovernmentIdType } from '../../generated/prisma/enums';
import { hashPassword } from '../auth/password';
import { accountDocuments } from '../accounts/account-documents';
import { ADMIN_FORM_FIELDS, explainUniqueViolation, planIdentity, saveAccount, type Identity } from '../accounts/identity';
import { generatePassword, sendWelcomeSms } from '../accounts/new-account';
import { uploadClaims } from '../uploads/uploads.service';
import { DEFAULT_FAMILY_PREFERENCES } from '../users/preferences';
import { familyMembersRepository as repo, type FamilyMemberRow, type FamilySortField } from './family-members.repository';
import type { FamilyCreateExtras, FamilyCreateInput, FamilyListFilters } from './family-members.schemas';

const SORTS: readonly FamilySortField[] = ['name', 'status', 'registered'];

const familyLimit = () =>
  new AppError('FAMILY_LIMIT_REACHED', 'This patient already has a linked family member. Remove the existing link first', { fieldErrors: { patientId: 'FAMILY_LIMIT_REACHED' } });

/** users row (family) + its current link → FamilyMember. */
export function toFamilyMember(row: FamilyMemberRow): FamilyMember {
  const link = row.familyLinks[0];
  return {
    _id: row.id,
    name: row.name,
    mobile: row.mobile,
    ...(row.email ? { email: row.email } : {}),
    relationship: link?.relationship ?? 'other',
    patient: link ? { _id: link.patient.id, name: link.patient.name } : { _id: '', name: '' },
    accountStatus: row.accountStatus,
    registeredAt: row.createdAt.toISOString(),
    approvedAt: row.approvedAt?.toISOString() ?? null,
    ...(row.governmentIdType ? { govIdType: row.governmentIdType } : {}),
    ...(row.governmentIdLast4 ? { govIdLastFour: row.governmentIdLast4 } : {}),
    ...(link?.relationshipProof ? { proofFileName: link.relationshipProof.fileName } : {}),
    rejectionReason: row.rejectionReason ?? link?.rejectionReason ?? null,
  };
}

async function member(id: string): Promise<FamilyMember> {
  const row = await repo.findMember(getDb(), id);
  if (!row) throw notFound();
  return toFamilyMember(row);
}

/** One-line address from the stored parts (family registration may not collect one). */
const addressLine = (a: { addressStreet: string | null; addressCity: string | null; addressState: string | null; addressPincode: string | null }): string =>
  [a.addressStreet, a.addressCity, a.addressState, a.addressPincode].filter(Boolean).join(', ');

export const familyMembersService = {
  /** GET /family-members/:id (admin): the review screen. Documents without links. */
  async detail(id: string): Promise<FamilyMemberDetail> {
    const db = getDb();
    const [row, address, docs] = await Promise.all([repo.findMember(db, id), repo.findAddress(db, id), accountDocuments.list('family', id)]);
    if (!row || !docs) throw notFound();
    const line = address ? addressLine(address) : '';
    return { ...toFamilyMember(row), ...(line ? { address: line } : {}), selfRegistered: docs.selfRegistered, documents: docs.documents };
  },

  /** GET /family-members/:id/documents/:kind (admin): signed link (≤ 5 min), audited. */
  openDocument(auth: AuthContext, id: string, kind: string, meta: RequestMeta): Promise<SignedUrl> {
    return accountDocuments.open(auth, 'family', id, kind, meta);
  },

  async list(f: FamilyListFilters): Promise<{ items: FamilyMember[]; pagination: Pagination }> {
    const sort = sortOf(f.sort, SORTS, { field: 'registered', dir: 'desc' });
    const { rows, total } = await repo.list(getDb(), { search: f.search, ...(f.status ? { status: f.status } : {}), ...(f.relationship ? { relationship: f.relationship } : {}) }, sort, f.page, f.limit);
    return { items: rows.map(toFamilyMember), pagination: pagination(f.page, f.limit, total) };
  },

  /**
   * Admin adds a family member and links them to the patient at once (active). One active family member
   * per patient → FAMILY_LIMIT_REACHED. "Generate a password" sends a temporary one by SMS; otherwise the
   * person sets their own with "Forgot password".
   */
  async create(auth: AuthContext, input: FamilyCreateInput, extras: FamilyCreateExtras, meta: RequestMeta): Promise<FamilyMember> {
    const db = getDb();
    const patient = await repo.findPatient(db, extras.patientId);
    if (!patient || patient.status !== 'active') throw new AppError('NOT_FOUND', 'Patient not found', { fieldErrors: { patientId: 'family.patient' } });

    const govIdNumber = normalizeGovId(input.govIdNumber);
    const identity: Identity = { mobile: extras.mobile, govIdHash: govIdHash(input.govIdType, govIdNumber) };
    const plan = await planIdentity(db, identity, ADMIN_FORM_FIELDS);
    if (patient.familyLinks.length > 0) throw familyLimit();

    const password = generatePassword();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    let saved;
    try {
      saved = await explainUniqueViolation(db, identity, ADMIN_FORM_FIELDS, () =>
        db.$transaction(async (tx) => {
          const proof = extras.relationshipProofFileId
            ? await uploadClaims.require(tx, extras.relationshipProofFileId, { ownerId: auth.userId, contexts: ['relationship_proof'], field: 'relationshipProofFileId', errorKey: 'register.proofRequired' })
            : null;
          const account = await saveAccount(tx, plan, {
            name: input.name,
            mobile: extras.mobile,
            passwordHash,
            role: 'family',
            accountStatus: 'active',
            createdById: auth.userId,
            approvedById: auth.userId,
            approvedAt: now,
            ...govIdColumns(input.govIdType as GovernmentIdType, govIdNumber),
            notificationPreferences: { ...DEFAULT_FAMILY_PREFERENCES },
            language: 'en',
          });
          await tx.familyLink.create({
            data: { patientId: patient.id, familyUserId: account.id, relationship: input.relationship, relationshipProofUploadId: proof?.id ?? null, status: 'active', linkedAt: now, approvedById: auth.userId },
            select: { id: true },
          });
          if (proof) await uploadClaims.attach(tx, [proof.id], account.id);
          await writeAudit(
            tx,
            {
              action: 'create',
              resource: 'user',
              resourceId: account.id,
              resourceLabel: input.name,
              performedById: auth.userId,
              changes: { role: 'family', accountStatus: 'active', patientId: patient.id, ...(account.reused ? { reusedRejectedAccount: true } : {}) },
            },
            meta,
          );
          return account;
        }),
        // The one-family-member index (family_links_one_per_patient) lost a race.
        async () => familyLimit(),
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw familyLimit();
      throw err;
    }

    if (input.autoPassword) sendWelcomeSms(extras.mobile, input.name, password);
    return member(saved.id);
  },
};
