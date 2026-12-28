import type { Pagination, Prescription, SignedUrl, StaffPrescription } from '@fc/contracts';
import { getDb, type Db, type Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid, sortOf } from '../../common/schemas';
import { isoDay } from '../../common/utils/ist';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { recipients } from '../notifications/recipients';
import { assignedTo } from '../patients/patients.repository';
import { auditedDownload } from '../uploads/file-download';
import { uploadClaims } from '../uploads/uploads.service';
import { familyCanSee } from '../visits/visits.repository';
import { prescriptionApproved, prescriptionRejected, prescriptionSubmitted, type PrescriptionFacts } from './prescription-notices';
import type { MineQuery, PrescriptionInput, PrescriptionListQuery, RejectInput } from './prescriptions.schemas';
import { prescriptionSelect, toAdminPrescription, toFamilyPrescription, toStaffPrescription, type PrescriptionRow } from './prescriptions.serializer';

type Client = Db | Tx;
const FILE_CONTEXTS = ['prescription'] as const;
const SORT_FIELDS = ['createdAt', 'prescribedOn', 'uploadedAt'] as const;
const utcDay = (d: string) => new Date(`${d}T00:00:00Z`);

/** Prescriptions a family member may see: approved, for their patient through an active link. */
export const familyRxGate = (familyUserId: string): Prisma.PrescriptionWhereInput => ({ status: 'approved', patient: familyCanSee(familyUserId) });

const find = (db: Client, where: Prisma.PrescriptionWhereInput): Promise<PrescriptionRow | null> => db.prescription.findFirst({ where, select: prescriptionSelect });

/** SELECT … FOR UPDATE, then the current row: every status change starts here. */
async function lock(tx: Tx, id: string): Promise<PrescriptionRow | null> {
  await tx.$queryRaw`SELECT id FROM prescriptions WHERE id = ${id}::uuid FOR UPDATE`;
  return find(tx, { id });
}

const factsOf = (row: PrescriptionRow): PrescriptionFacts => ({ id: row.id, patientId: row.patientId, patientName: row.patient.name, doctorId: row.doctorId, doctorName: row.doctor.name });
const label = (patientName: string, prescribedOn: Date | string) => `${patientName} · ${typeof prescribedOn === 'string' ? prescribedOn : isoDay(prescribedOn)}`;
const content = (input: PrescriptionInput) => ({
  prescribedOn: utcDay(input.prescribedOn),
  diagnosis: input.diagnosis ?? null,
  medicines: input.medicines.map((m) => ({ name: m.name, dosage: m.dosage, frequency: m.frequency, duration: m.duration, ...(m.instructions ? { instructions: m.instructions } : {}) })),
  medicationDetails: input.medicationDetails ?? null,
  notes: input.notes ?? null,
});

/** The prescription file: a `prescription` upload by the caller, unattached and recent; marked attached here. */
async function claimFile(tx: Tx, auth: AuthContext, fileId: string): Promise<string> {
  const file = await uploadClaims.require(tx, fileId, { ownerId: auth.userId, contexts: FILE_CONTEXTS, field: 'fileId', errorKey: 'rx.file' });
  await uploadClaims.attach(tx, [file.id], auth.userId);
  return file.id;
}

/** Who the prescription is for and by: admin names an active doctor; a doctor must be assigned to the patient now. */
async function resolveParties(db: Client, auth: AuthContext, input: PrescriptionInput): Promise<{ patientId: string; doctor: { id: string; trustedPrescriber: boolean } }> {
  const patientId = isUuid(input.patientId) ? input.patientId.toLowerCase() : null;
  if (auth.role === 'doctor') {
    const patient = patientId ? await db.patient.findFirst({ where: { id: patientId, ...assignedTo(auth.userId) }, select: { id: true } }) : null;
    if (!patient) throw notFound('Patient not found');
    const me = await db.user.findUnique({ where: { id: auth.userId }, select: { id: true, trustedPrescriber: true } });
    if (!me) throw notFound();
    return { patientId: patient.id, doctor: me };
  }
  const doctor = input.doctorId && isUuid(input.doctorId) ? await db.user.findFirst({ where: { id: input.doctorId.toLowerCase(), role: 'doctor', accountStatus: 'active' }, select: { id: true, trustedPrescriber: true } }) : null;
  if (!doctor) throw new AppError('VALIDATION_ERROR', 'Choose the prescribing doctor', { fieldErrors: { doctorId: 'rx.doctor' } });
  const patient = patientId ? await db.patient.findUnique({ where: { id: patientId }, select: { id: true } }) : null;
  if (!patient) throw notFound('Patient not found');
  return { patientId: patient.id, doctor };
}

export const prescriptionsService = {
  /**
   * GET /prescriptions. Admin: every status, any patient. Family: approved only (status ignored), their linked
   * patient only (another patientId → 404), and no file link (they download through the audited endpoint).
   */
  async list(auth: AuthContext, q: PrescriptionListQuery): Promise<{ items: Prescription[]; pagination: Pagination }> {
    const db = getDb();
    const family = auth.role === 'family';
    const and: Prisma.PrescriptionWhereInput[] = [];
    if (family) {
      and.push(familyRxGate(auth.userId));
      if (q.patientId) {
        if (!isUuid(q.patientId) || !(await db.patient.findFirst({ where: { id: q.patientId.toLowerCase(), ...familyCanSee(auth.userId) }, select: { id: true } }))) throw notFound();
        and.push({ patientId: q.patientId.toLowerCase() });
      }
    } else {
      if (q.status) and.push({ status: q.status });
      if (q.patientId) {
        if (!isUuid(q.patientId)) return { items: [], pagination: pagination(q.page, q.limit, 0) };
        and.push({ patientId: q.patientId.toLowerCase() });
      }
      if (q.search) and.push({ OR: [{ patient: { name: { contains: q.search, mode: 'insensitive' } } }, { doctor: { name: { contains: q.search, mode: 'insensitive' } } }, { diagnosis: { contains: q.search, mode: 'insensitive' } }] });
    }
    if (q.startDate) and.push({ prescribedOn: { gte: utcDay(q.startDate) } });
    if (q.endDate) and.push({ prescribedOn: { lte: utcDay(q.endDate) } });

    const sort = sortOf(q.sort, SORT_FIELDS, family ? { field: 'prescribedOn', dir: 'desc' } : { field: 'createdAt', dir: 'desc' });
    const field = sort.field === 'uploadedAt' ? 'createdAt' : sort.field;
    const where: Prisma.PrescriptionWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      db.prescription.findMany({ where, orderBy: [{ [field]: sort.dir }, { createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, select: prescriptionSelect }),
      db.prescription.count({ where }),
    ]);
    // Family: the serializer refuses anything not approved; filtering here keeps one bad row from failing the page.
    const items = family ? await Promise.all(rows.filter((r) => r.status === 'approved').map(toFamilyPrescription)) : await Promise.all(rows.map(toAdminPrescription));
    return { items, pagination: pagination(q.page, q.limit, total) };
  },

  /** GET /prescriptions/mine: the doctor's own uploads, newest first. */
  async mine(auth: AuthContext, q: MineQuery): Promise<{ items: StaffPrescription[]; pagination: Pagination }> {
    const db = getDb();
    const where: Prisma.PrescriptionWhereInput = { doctorId: auth.userId, ...(q.status ? { status: q.status } : {}) };
    const [rows, total] = await Promise.all([
      db.prescription.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, select: prescriptionSelect }),
      db.prescription.count({ where }),
    ]);
    return { items: await Promise.all(rows.map(toStaffPrescription)), pagination: pagination(q.page, q.limit, total) };
  },

  /**
   * POST /prescriptions. Admin uploads (for a named doctor) and trusted prescribers publish at once
   * (publishedDirectly): prescription:approved to the doctor and the family room, and the family notification.
   * Everyone else waits for approval: prescription:submitted to admins.
   */
  async create(auth: AuthContext, input: PrescriptionInput, meta: RequestMeta): Promise<Prescription | StaffPrescription> {
    const db = getDb();
    const { patientId, doctor } = await resolveParties(db, auth, input);
    const admin = auth.role !== 'doctor';
    const direct = admin || doctor.trustedPrescriber;
    const id = await db.$transaction(async (tx) => {
      const uploadId = await claimFile(tx, auth, input.fileId);
      const at = new Date();
      const row = await tx.prescription.create({
        data: {
          patientId,
          doctorId: doctor.id,
          uploadedById: auth.userId,
          uploadId,
          ...content(input),
          status: direct ? 'approved' : 'pending',
          publishedDirectly: direct,
          // An admin upload is its own review; a trusted prescriber's has none.
          ...(admin ? { reviewedById: auth.userId, reviewedAt: at } : {}),
        },
        select: prescriptionSelect,
      });
      await writeAudit(tx, { action: 'create', resource: 'prescription', resourceId: row.id, resourceLabel: label(row.patient.name, row.prescribedOn), performedById: auth.userId, changes: { status: row.status, publishedDirectly: direct, doctorId: doctor.id, fileId: uploadId } }, meta);
      if (direct) await prescriptionApproved(tx, factsOf(row), await recipients.family(tx, patientId), { notifyDoctor: false });
      else await prescriptionSubmitted(tx, factsOf(row), await recipients.admins(tx), { resubmitted: false });
      return row.id;
    });
    requestOutboxPublish();
    const row = await find(db, { id });
    if (!row) throw notFound();
    return admin ? toAdminPrescription(row) : toStaffPrescription(row);
  },

  /**
   * PUT /prescriptions/:id: the doctor corrects their own rejected prescription → pending again, version + 1.
   * A new file replaces the old one (released for the upload cleanup job); the same fileId keeps it.
   */
  async resubmit(auth: AuthContext, id: string, input: PrescriptionInput, meta: RequestMeta): Promise<StaffPrescription> {
    const db = getDb();
    if (!(await find(db, { id, doctorId: auth.userId }))) throw notFound();
    await db.$transaction(async (tx) => {
      const row = await lock(tx, id);
      if (!row || row.doctorId !== auth.userId) throw notFound();
      if (row.status !== 'rejected') throw new AppError('ALREADY_PROCESSED', 'Only a rejected prescription can be corrected', { details: { status: row.status } });
      if (!isUuid(input.patientId) || input.patientId.toLowerCase() !== row.patientId) throw new AppError('VALIDATION_ERROR', 'A correction is for the same patient', { fieldErrors: { patientId: 'rx.patient' } });
      const sameFile = input.fileId.toLowerCase() === row.upload.id;
      const uploadId = sameFile ? row.upload.id : await claimFile(tx, auth, input.fileId);
      const done = await tx.prescription.updateMany({
        where: { id, status: 'rejected', version: row.version },
        data: { ...content(input), uploadId, status: 'pending', version: row.version + 1, reviewedById: null, reviewedAt: null, rejectionReason: null },
      });
      if (!done.count) throw new AppError('ALREADY_PROCESSED', 'Only a rejected prescription can be corrected');
      if (!sameFile) await tx.upload.updateMany({ where: { id: row.upload.id, ownerId: auth.userId }, data: { attachedAt: null } });
      await writeAudit(tx, { action: 'update', resource: 'prescription', resourceId: id, resourceLabel: label(row.patient.name, input.prescribedOn), performedById: auth.userId, changes: { resubmitted: true, version: row.version + 1, status: { from: 'rejected', to: 'pending' }, fileReplaced: !sameFile } }, meta);
      await prescriptionSubmitted(tx, factsOf(row), await recipients.admins(tx), { resubmitted: true });
    });
    requestOutboxPublish();
    const row = await find(db, { id });
    if (!row) throw notFound();
    return toStaffPrescription(row);
  },

  /** pending → approved (admin): published to the family; the doctor is told. */
  approve(auth: AuthContext, id: string, meta: RequestMeta): Promise<Prescription> {
    return decide(id, async (tx, row, at) => {
      await setStatus(tx, row, { status: 'approved', reviewedById: auth.userId, reviewedAt: at });
      await tx.approvalRecord.create({ data: { subjectType: 'prescription', subjectId: row.id, decision: 'approved', version: row.version, decidedById: auth.userId, decidedAt: at } });
      await writeAudit(tx, { action: 'approve', resource: 'prescription', resourceId: row.id, resourceLabel: label(row.patient.name, row.prescribedOn), performedById: auth.userId, changes: { status: { from: 'pending', to: 'approved' }, version: row.version } }, meta);
      await prescriptionApproved(tx, factsOf(row), await recipients.family(tx, row.patientId), { notifyDoctor: true });
    });
  },

  /** pending → rejected (admin) with a reason, for the doctor only (never the family). */
  reject(auth: AuthContext, id: string, input: RejectInput, meta: RequestMeta): Promise<Prescription> {
    return decide(id, async (tx, row, at) => {
      await setStatus(tx, row, { status: 'rejected', reviewedById: auth.userId, reviewedAt: at, rejectionReason: input.reason });
      await tx.approvalRecord.create({ data: { subjectType: 'prescription', subjectId: row.id, decision: 'rejected', reason: input.reason, version: row.version, decidedById: auth.userId, decidedAt: at } });
      await writeAudit(tx, { action: 'reject', resource: 'prescription', resourceId: row.id, resourceLabel: label(row.patient.name, row.prescribedOn), performedById: auth.userId, changes: { status: { from: 'pending', to: 'rejected' }, version: row.version, reason: input.reason } }, meta);
      await prescriptionRejected(tx, factsOf(row), input.reason);
    });
  },

  /** GET /prescriptions/:id/download (admin, family). Family: approved and their patient, else 404. Audited. */
  async download(auth: AuthContext, id: string, meta: RequestMeta): Promise<SignedUrl> {
    const db = getDb();
    const row = await find(db, auth.role === 'family' ? { AND: [{ id }, familyRxGate(auth.userId)] } : { id });
    if (!row || (auth.role === 'family' && row.status !== 'approved')) throw notFound();
    return auditedDownload(auth, row.upload, { resource: 'prescription', id: row.id, label: label(row.patient.name, row.prescribedOn), patientId: row.patientId }, meta);
  },
};

/**
 * The only way a prescription leaves pending (besides the doctor's correction of a rejected one). In one
 * transaction: SELECT … FOR UPDATE, the current-state check (ALREADY_PROCESSED unless pending), the change guarded
 * by the locked version, an approval_records row, an audit row and the outbox events.
 */
async function decide(id: string, apply: (tx: Tx, row: PrescriptionRow, at: Date) => Promise<void>): Promise<Prescription> {
  const db = getDb();
  await db.$transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row) throw notFound();
    if (row.status !== 'pending') throw new AppError('ALREADY_PROCESSED', 'This prescription was already processed', { details: { status: row.status } });
    await apply(tx, row, new Date());
  });
  requestOutboxPublish();
  const row = await find(db, { id });
  if (!row) throw notFound();
  return toAdminPrescription(row);
}

async function setStatus(tx: Tx, row: PrescriptionRow, data: { status: 'approved' | 'rejected'; reviewedById: string; reviewedAt: Date; rejectionReason?: string }): Promise<void> {
  const done = await tx.prescription.updateMany({ where: { id: row.id, status: 'pending', version: row.version }, data });
  if (!done.count) throw new AppError('ALREADY_PROCESSED', 'This prescription was already processed');
}
