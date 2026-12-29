import type { Pagination, Ref, SignedUrl, StaffDetail, StaffMember, StaffRole } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { sortOf } from '../../common/schemas';
import { govIdColumns, govIdHash, normalizeGovId } from '../../common/utils/gov-id';
import { istDate, istInstant, istMonthBounds } from '../../common/utils/ist';
import type { Designation, GovernmentIdType } from '../../generated/prisma/enums';
import { hashPassword } from '../auth/password';
import { accountDocuments } from '../accounts/account-documents';
import { ADMIN_FORM_FIELDS, explainUniqueViolation, planIdentity, saveAccount, type Identity } from '../accounts/identity';
import { generatePassword, sendWelcomeSms } from '../accounts/new-account';
import { uploadClaims } from '../uploads/uploads.service';
import { nextStart } from '../patients/patients.serializer';
import { toVisit, visitClock } from '../visits/visit.serializer';
import { caretakersRepository as repo, type StaffSortField } from './caretakers.repository';
import type { StaffCreateExtras, StaffCreateInput, StaffListFilters } from './caretakers.schemas';
import { toStaffMember } from './caretakers.serializer';

const SORTS: readonly StaffSortField[] = ['name', 'designation', 'patients', 'status', 'registered'];
/** A visit counts as on time when the check-in is at most this late. */
const ON_TIME_GRACE_MS = 15 * 60_000;
const REVIEW_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

const round1 = (n: number) => Math.round(n * 10) / 10;

async function member(id: string): Promise<StaffMember> {
  const row = await repo.findMember(getDb(), id);
  if (!row) throw notFound();
  return toStaffMember(row);
}

export const caretakersService = {
  async list(f: StaffListFilters): Promise<{ items: StaffMember[]; pagination: Pagination }> {
    const sort = sortOf(f.sort, SORTS, { field: 'name', dir: 'asc' });
    const { rows, total } = await repo.list(getDb(), { search: f.search, ...(f.status ? { status: f.status } : {}), ...(f.designation ? { designation: f.designation } : {}) }, sort, f.page, f.limit);
    return { items: rows.map(toStaffMember), pagination: pagination(f.page, f.limit, total) };
  },

  /**
   * Profile with current patients and figures: visits completed this month (IST), on-time rate of those
   * (check-in ≤ 15 min after the start), approval rate and average review time of care updates (90 days).
   */
  async detail(id: string): Promise<StaffDetail> {
    const db = getDb();
    const base = await member(id);
    const today = istDate();
    const [monthStart, monthEnd] = istMonthBounds();
    const [patients, completed, reviewed, recent, extras, docs] = await Promise.all([
      repo.currentPatients(db, id),
      repo.completedVisitsBetween(db, id, monthStart, monthEnd),
      repo.reviewedUpdatesSince(db, id, new Date(Date.now() - REVIEW_WINDOW_MS)),
      repo.recentVisits(db, id, today),
      repo.findProfileExtras(db, id),
      accountDocuments.list('staff', id),
    ]);
    if (!docs) throw notFound();
    const clock = await visitClock();
    const upcoming = await repo.upcomingVisits(db, id, patients.map((p) => p.patient.id), today);

    const onTime = completed.filter((v) => v.checkInAt && v.checkInAt.getTime() <= istInstant(v.date, v.startTime).getTime() + ON_TIME_GRACE_MS).length;
    const approved = reviewed.filter((u) => u.status === 'approved').length;
    const reviewHours = reviewed.filter((u) => u.reviewedAt).map((u) => ((u.reviewedAt as Date).getTime() - u.submittedAt.getTime()) / 3_600_000);

    return {
      ...base,
      ...(base.role === 'doctor' && extras?.clinic ? { clinic: extras.clinic } : {}),
      ...(base.role === 'caretaker' && extras?.experience ? { experience: extras.experience } : {}),
      selfRegistered: docs.selfRegistered,
      documents: docs.documents,
      patients: patients.map(({ patient }) => ({
        _id: patient.id,
        name: patient.name,
        patientCode: patient.patientCode,
        nextVisitAt: nextStart(upcoming.filter((v) => v.patientId === patient.id))?.toISOString() ?? null,
      })),
      stats: {
        visitsThisMonth: completed.length,
        onTimeRate: completed.length ? Math.round((onTime / completed.length) * 100) : 0,
        approvalRate: reviewed.length ? Math.round((approved / reviewed.length) * 100) : 0,
        avgReviewHours: reviewHours.length ? round1(reviewHours.reduce((a, b) => a + b, 0) / reviewHours.length) : 0,
      },
      recentVisits: recent.map((v) => toVisit(v, clock)),
    };
  },

  /** GET /caretakers/:id/documents/:kind (admin): signed link (≤ 5 min), audited. */
  openDocument(auth: AuthContext, id: string, kind: string, meta: RequestMeta): Promise<SignedUrl> {
    return accountDocuments.open(auth, 'staff', id, kind, meta);
  },

  /**
   * Admin adds a care team member: active at once. The ID document and photo were uploaded by the admin
   * (POST /uploads) and are claimed here. "Generate a password" sends a temporary one by SMS.
   */
  async create(auth: AuthContext, input: StaffCreateInput, extras: StaffCreateExtras, meta: RequestMeta): Promise<StaffMember> {
    const db = getDb();
    const role: Designation = input.designation;
    const govIdNumber = normalizeGovId(input.govIdNumber);
    const registrationNumber = role === 'doctor' ? (extras.registrationNumber ?? '').toUpperCase() : null;
    const email = input.email ? input.email : null;
    const identity: Identity = { mobile: extras.mobile, email, govIdHash: govIdHash(input.govIdType, govIdNumber), registrationNumber };
    const plan = await planIdentity(db, identity, ADMIN_FORM_FIELDS);

    const password = input.autoPassword ? generatePassword() : (input.password as string);
    const passwordHash = await hashPassword(password);
    const now = new Date();

    const saved = await explainUniqueViolation(db, identity, ADMIN_FORM_FIELDS, () =>
      db.$transaction(async (tx) => {
        const idDoc = extras.idDocumentFileId
          ? await uploadClaims.require(tx, extras.idDocumentFileId, { ownerId: auth.userId, contexts: ['id_document'], field: 'idDocumentFileId', errorKey: 'register.idDocRequired' })
          : null;
        const photo = extras.photoFileId
          ? await uploadClaims.require(tx, extras.photoFileId, { ownerId: auth.userId, contexts: ['profile_photo'], field: 'photoFileId', errorKey: 'profileChange.photo' })
          : null;

        const account = await saveAccount(tx, plan, {
          name: input.name,
          mobile: extras.mobile,
          email,
          passwordHash,
          role,
          designation: role,
          accountStatus: 'active',
          createdById: auth.userId,
          approvedById: auth.userId,
          approvedAt: now,
          addressStreet: input.address,
          qualification: input.qualification?.trim() || null,
          specialisation: input.specialization?.trim() || null,
          registrationNumber,
          ...govIdColumns(input.govIdType as GovernmentIdType, govIdNumber),
          governmentIdUploadId: idDoc?.id ?? null,
          photoUploadId: photo?.id ?? null,
          language: 'en',
        });
        const files = [idDoc?.id, photo?.id].filter((x): x is string => !!x);
        if (files.length) await uploadClaims.attach(tx, files, account.id);
        await writeAudit(
          tx,
          { action: 'create', resource: 'user', resourceId: account.id, resourceLabel: input.name, performedById: auth.userId, changes: { role, accountStatus: 'active', ...(account.reused ? { reusedRejectedAccount: true } : {}) } },
          meta,
        );
        return account;
      }),
    );

    if (input.autoPassword) sendWelcomeSms(extras.mobile, input.name, password);
    return member(saved.id);
  },

  async mobileAvailable(mobile: string): Promise<{ available: boolean }> {
    return { available: !(await repo.mobileTaken(getDb(), mobile)) };
  },

  async lookup(role?: StaffRole): Promise<Array<Ref & { role: StaffRole }>> {
    return (await repo.lookup(getDb(), role)).map((u) => ({ _id: u.id, name: u.name, role: u.role as StaffRole }));
  },
};
