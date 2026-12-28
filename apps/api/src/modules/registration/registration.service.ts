import type { FamilyRegisterResponse, RegistrationState, RegistrationStatus, StaffRegisterResponse } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { logger } from '../../common/logger';
import { govIdColumns, govIdHash, normalizeGovId } from '../../common/utils/gov-id';
import { createLimiter } from '../../common/middleware/rate-limit';
import type { GovernmentIdType } from '../../generated/prisma/enums';
import { hashPassword } from '../auth/password';
import { uploadClaims } from '../uploads/uploads.service';
import { DEFAULT_FAMILY_PREFERENCES } from '../users/preferences';
import { REGISTER_FIELDS, explainUniqueViolation, planIdentity, saveAccount, type Identity, type SavedAccount } from '../accounts/identity';
import { registrationRepository as repo } from './registration.repository';
import type { FamilyRegisterInput, StaffRegisterInput } from './registration.schemas';

/** Availability checks and the status lookup answer per mobile/email: rate-limited against enumeration. */
const lookupLimiter = createLimiter({ name: 'registration-lookup', points: 30, durationSeconds: 60 });
/** New accounts per IP. */
const registerLimiter = createLimiter({ name: 'register', points: 5, durationSeconds: 3600, message: 'Too many registrations from this network. Please try again later' });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function auditSelfRegistration(tx: Tx, saved: SavedAccount, role: string, meta: RequestMeta): Promise<void> {
  const changes = { selfRegistration: true, role, ...(saved.reused ? { reusedRejectedAccount: true } : {}) };
  await writeAudit(tx, { action: 'create', resource: 'user', resourceId: saved.id, resourceLabel: saved.name, performedById: saved.id, changes }, meta);
}

export const registrationService = {
  async checkMobile(mobile: string, meta: RequestMeta): Promise<{ available: boolean }> {
    await lookupLimiter.consume(meta.ip ?? 'unknown');
    return { available: !(await repo.mobileTaken(getDb(), mobile)) };
  },

  async checkEmail(email: string, meta: RequestMeta): Promise<{ available: boolean }> {
    await lookupLimiter.consume(meta.ip ?? 'unknown');
    return { available: !(await repo.emailTaken(getDb(), email)) };
  },

  /** Doctor registration numbers are unique across all accounts, including pending registrations. */
  async checkRegistrationNumber(number: string, meta: RequestMeta): Promise<{ available: boolean }> {
    await lookupLimiter.consume(meta.ip ?? 'unknown');
    return { available: !(await repo.registrationNumberTaken(getDb(), number)) };
  },

  async status(mobile: string, meta: RequestMeta): Promise<RegistrationStatus> {
    await lookupLimiter.consume(meta.ip ?? 'unknown');
    const user = await repo.findSelfRegistration(getDb(), mobile);
    if (!user) throw notFound('No registration found for this mobile number');

    const link = user.familyLinks[0];
    let status: RegistrationState;
    let reason: string | null = null;
    let reviewedAt: Date | null = null;
    if (user.accountStatus === 'rejected' || link?.status === 'rejected') {
      status = 'rejected';
      reason = user.rejectionReason ?? link?.rejectionReason ?? null;
      reviewedAt = user.updatedAt;
    } else if (user.accountStatus === 'pending_approval' || (user.role === 'family' && link?.status === 'pending')) {
      status = 'pending_approval';
    } else {
      status = 'approved';
      reviewedAt = user.approvedAt ?? link?.linkedAt ?? null;
    }

    return {
      status,
      role: user.role === 'family' ? 'family' : (user.role as 'caretaker' | 'nurse' | 'doctor'),
      fullName: user.name,
      ...(user.role === 'family' ? { patientName: link?.patient.name ?? null } : {}),
      submittedAt: user.createdAt.toISOString(),
      reviewedAt: reviewedAt?.toISOString() ?? null,
      reason,
    };
  },

  /** Family member asks for access: pending user + pending family link, both reviewed by an admin. */
  async registerFamily(input: FamilyRegisterInput, meta: RequestMeta): Promise<FamilyRegisterResponse> {
    await registerLimiter.consume(meta.ip ?? 'unknown');

    const govIdNumber = normalizeGovId(input.governmentIdNumber);
    const email = input.email ? input.email : null;
    const identity: Identity = { mobile: input.mobile, email, govIdHash: govIdHash(input.governmentIdType, govIdNumber) };
    const fields = REGISTER_FIELDS('governmentIdNumber');

    const patient = UUID.test(input.patientId) ? await repo.findPatientForRequest(getDb(), input.patientId) : null;
    if (!patient || patient.status !== 'active') {
      throw new AppError('NOT_FOUND', 'Patient not found', { fieldErrors: { patientId: 'register.patient' } });
    }
    const linked = () => new AppError('PATIENT_LINKED', 'This patient already has a linked family member. Only one is allowed', { fieldErrors: { patientId: 'register.patientLinked' } });
    if (patient._count.familyLinks > 0) throw linked();
    // Live accounts holding the mobile / email / ID → DUPLICATE_*; a rejected one is taken over.
    const plan = await planIdentity(getDb(), identity, fields);

    const passwordHash = await hashPassword(input.password);
    const user = await explainUniqueViolation(
      getDb(),
      identity,
      fields,
      () =>
        getDb().$transaction(async (tx) => {
          const idDoc = await uploadClaims.require(tx, input.idDocumentFileId, { ownerId: null, contexts: ['id_document'], field: 'idDocumentFileId', errorKey: 'register.idDocRequired' });
          const proof = await uploadClaims.require(tx, input.relationshipProofFileId, { ownerId: null, contexts: ['relationship_proof'], field: 'relationshipProofFileId', errorKey: 'register.proofRequired' });

          const created = await saveAccount(tx, plan, {
            name: input.fullName,
            mobile: input.mobile,
            email,
            passwordHash,
            role: 'family',
            accountStatus: 'pending_approval',
            ...govIdColumns(input.governmentIdType as GovernmentIdType, govIdNumber),
            governmentIdUploadId: idDoc.id,
            notificationPreferences: { ...DEFAULT_FAMILY_PREFERENCES },
            language: meta.language,
          });
          await repo.createFamilyLink(tx, { patientId: patient.id, familyUserId: created.id, relationship: input.relationship, relationshipProofUploadId: proof.id });
          await uploadClaims.attach(tx, [idDoc.id, proof.id], created.id);
          await auditSelfRegistration(tx, created, 'family', meta);
          return created;
        }),
      // The partial unique index on family_links (one pending/active link per patient) lost a race.
      async () => linked(),
    );

    logger.info({ userId: user.id }, 'family access requested');
    return {
      _id: user.id,
      fullName: user.name,
      accountStatus: 'pending_approval',
      message: 'Your access request has been submitted. You can sign in once the care team approves it',
    };
  },

  /** Caretaker, nurse or doctor signs up: pending account until an admin approves it. */
  async registerStaff(input: StaffRegisterInput, meta: RequestMeta): Promise<StaffRegisterResponse> {
    await registerLimiter.consume(meta.ip ?? 'unknown');

    const govIdNumber = normalizeGovId(input.govIdNumber);
    const registrationNumber = input.role === 'doctor' ? (input.doctor?.registrationNumber ?? '').toUpperCase() : null;
    const identity: Identity = { mobile: input.mobile, govIdHash: govIdHash(input.govIdType, govIdNumber), registrationNumber };
    const fields = REGISTER_FIELDS('govIdNumber');
    const plan = await planIdentity(getDb(), identity, fields);

    const profile =
      input.role === 'doctor'
        ? { registrationNumber, specialisation: input.doctor?.specialization ?? null, clinic: input.doctor?.clinic || null }
        : input.role === 'nurse'
          ? { qualification: input.nurse?.qualification ?? null, specialisation: input.nurse?.specialization || null }
          : { qualification: input.caretaker?.qualification || null, experience: input.caretaker?.experience || null };

    const passwordHash = await hashPassword(input.password);
    const user = await explainUniqueViolation(getDb(), identity, fields, () =>
      getDb().$transaction(async (tx) => {
        const idDoc = await uploadClaims.require(tx, input.govIdFileId, { ownerId: null, contexts: ['id_document'], field: 'govIdFileId', errorKey: 'register.idDocRequired' });
        const photo = input.photoFileId
          ? await uploadClaims.require(tx, input.photoFileId, { ownerId: null, contexts: ['profile_photo'], field: 'photoFileId', errorKey: 'profileChange.photo' })
          : null;

        const created = await saveAccount(tx, plan, {
          name: input.fullName,
          mobile: input.mobile,
          passwordHash,
          role: input.role,
          designation: input.role,
          accountStatus: 'pending_approval',
          addressStreet: input.address,
          ...profile,
          ...govIdColumns(input.govIdType as GovernmentIdType, govIdNumber),
          governmentIdUploadId: idDoc.id,
          photoUploadId: photo?.id ?? null,
          language: meta.language,
        });
        await uploadClaims.attach(tx, photo ? [idDoc.id, photo.id] : [idDoc.id], created.id);
        await auditSelfRegistration(tx, created, input.role, meta);
        return created;
      }),
    );

    logger.info({ userId: user.id, role: input.role }, 'staff registration submitted');
    return { registrationId: user.id, status: 'pending_approval', submittedAt: user.createdAt.toISOString() };
  },
};
