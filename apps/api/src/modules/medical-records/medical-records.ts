import type { RequestHandler } from 'express';
import { z } from 'zod';
import { MEDICAL_RECORD_TYPES, type MedicalRecord, type MedicalRecordType, type Pagination, type SignedUrl } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import { authOf, metaOf, type AuthContext, type RequestMeta } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { notFound } from '../../common/errors';
import { pagination, sendData, sendPage } from '../../common/http';
import { idParam, isUuid, pageQueryShape } from '../../common/schemas';
import { IST_OFFSET_MS } from '../../common/utils/ist';
import { parse } from '../../common/validation';
import { addEvent } from '../../infra/outbox/outbox';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { rooms } from '../../realtime/rooms';
import { notify } from '../notifications/notify';
import { recipients } from '../notifications/recipients';
import { auditedDownload } from '../uploads/file-download';
import { uploadClaims } from '../uploads/uploads.service';
import { DEFAULT_FAMILY_PREFERENCES, readPreferences } from '../users/preferences';
import { familyCanSee } from '../visits/visits.repository';

/* ───────────── Schemas ───────────── */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().trim().regex(DAY, 'INVALID_DATE_RANGE');
const TYPES = MEDICAL_RECORD_TYPES as readonly MedicalRecordType[] as [MedicalRecordType, ...MedicalRecordType[]];

/** GET /medical-records. `familyView` is accepted (the family apps send it) and changes nothing: families only ever get their view. */
export const recordListQuery = z
  .object({
    ...pageQueryShape,
    patientId: z.string().trim().optional(),
    familyView: z.string().optional(),
    type: z
      .union([z.enum(TYPES), z.literal('all'), z.literal('')])
      .optional()
      .transform((v) => (v === 'all' || v === '' ? undefined : v)),
    startDate: day.optional(),
    endDate: day.optional(),
  })
  .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate, { path: ['endDate'], message: 'INVALID_DATE_RANGE' });
type RecordListQuery = z.output<typeof recordListQuery>;

/** MedicalRecordCreateRequest (POST /medical-records, admin). */
export const recordCreateBody = z.object({
  patientId: z.string({ message: 'required' }).trim().min(1, 'required'),
  title: z.string({ message: 'record.title' }).trim().min(2, 'record.title').max(200, 'record.title'),
  type: z.enum(TYPES, { message: 'record.type' }),
  fileId: z.string({ message: 'upload.required' }).trim().min(1, 'upload.required'),
});
type RecordCreateInput = z.output<typeof recordCreateBody>;

/* ───────────── Serializer ───────────── */

const recordSelect = {
  id: true,
  patientId: true,
  title: true,
  type: true,
  status: true,
  createdAt: true,
  patient: { select: { name: true } },
  uploadedBy: { select: { id: true, name: true, role: true } },
  upload: { select: { id: true, storageKey: true, mimeType: true, fileName: true, sizeBytes: true } },
} as const satisfies Prisma.MedicalRecordSelect;
type RecordRow = Prisma.MedicalRecordGetPayload<{ select: typeof recordSelect }>;

export function toMedicalRecord(row: RecordRow): MedicalRecord {
  return {
    _id: row.id,
    title: row.title,
    type: row.type,
    uploadedBy: { _id: row.uploadedBy.id, name: row.uploadedBy.name, role: row.uploadedBy.role === 'doctor' ? 'doctor' : 'admin' },
    fileName: row.upload.fileName,
    fileType: row.upload.mimeType,
    fileSize: row.upload.sizeBytes,
    uploadDate: row.createdAt.toISOString(),
  };
}

/* ───────────── Service ───────────── */

/** Records anyone outside the admin team may see: published (never archived) and, for family, their patient. */
export const familyRecordGate = (familyUserId: string): Prisma.MedicalRecordWhereInput => ({ status: 'approved', patient: familyCanSee(familyUserId) });

/** IST calendar day → [start, next day start) as instants. */
const istDayStart = (d: string) => new Date(new Date(`${d}T00:00:00Z`).getTime() - IST_OFFSET_MS);

/** record:published → the family room; record_published to family members whose prescriptions preference is on (spec groups records with prescriptions). */
async function recordPublished(tx: Tx, row: RecordRow): Promise<void> {
  await addEvent(tx, 'record:published', { to: [rooms.patientFamily(row.patientId)], data: { recordId: row.id, patientId: row.patientId }, aggregate: { type: 'medical_record', id: row.id } });
  for (const f of await recipients.family(tx, row.patientId)) {
    if (!readPreferences(f.notificationPreferences, DEFAULT_FAMILY_PREFERENCES).prescriptions) continue;
    await notify(tx, { recipientId: f.id, type: 'record_published', title: `New document for ${row.patient.name}`, body: row.title, link: '/records', metadata: { recordId: row.id } });
  }
}

export const medicalRecordsService = {
  /**
   * GET /medical-records. Admin: patientId required (404 if unknown). Family: their linked patient (another
   * patientId → 404). Archived records are never listed, for anyone.
   */
  async list(auth: AuthContext, q: RecordListQuery): Promise<{ items: MedicalRecord[]; pagination: Pagination }> {
    const db = getDb();
    const and: Prisma.MedicalRecordWhereInput[] = [{ status: 'approved' }];
    const pid = q.patientId && isUuid(q.patientId) ? q.patientId.toLowerCase() : null;
    if (auth.role === 'family') {
      and.push(familyRecordGate(auth.userId));
      if (q.patientId) {
        if (!pid || !(await db.patient.findFirst({ where: { id: pid, ...familyCanSee(auth.userId) }, select: { id: true } }))) throw notFound();
        and.push({ patientId: pid });
      }
    } else {
      if (!pid || !(await db.patient.findUnique({ where: { id: pid }, select: { id: true } }))) throw notFound('Patient not found');
      and.push({ patientId: pid });
    }
    if (q.type) and.push({ type: q.type });
    if (q.search) and.push({ OR: [{ title: { contains: q.search, mode: 'insensitive' } }, { upload: { fileName: { contains: q.search, mode: 'insensitive' } } }] });
    if (q.startDate) and.push({ createdAt: { gte: istDayStart(q.startDate) } });
    if (q.endDate) and.push({ createdAt: { lt: new Date(istDayStart(q.endDate).getTime() + 86_400_000) } });
    const where: Prisma.MedicalRecordWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      db.medicalRecord.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, select: recordSelect }),
      db.medicalRecord.count({ where }),
    ]);
    // Defence in depth: nothing archived leaves, whatever the query returned.
    return { items: rows.filter((r) => r.status === 'approved').map(toMedicalRecord), pagination: pagination(q.page, q.limit, total) };
  },

  /** POST /medical-records (admin): published to the family at once (record:published + record_published). */
  async create(auth: AuthContext, input: RecordCreateInput, meta: RequestMeta): Promise<MedicalRecord> {
    const db = getDb();
    const patientId = isUuid(input.patientId) ? input.patientId.toLowerCase() : null;
    if (!patientId || !(await db.patient.findUnique({ where: { id: patientId }, select: { id: true } }))) throw notFound('Patient not found');
    const row = await db.$transaction(async (tx) => {
      const file = await uploadClaims.require(tx, input.fileId, { ownerId: auth.userId, contexts: ['medical_record'], field: 'fileId', errorKey: 'upload.required' });
      await uploadClaims.attach(tx, [file.id], auth.userId);
      const created = await tx.medicalRecord.create({ data: { patientId, title: input.title, type: input.type, uploadId: file.id, uploadedById: auth.userId }, select: recordSelect });
      await writeAudit(tx, { action: 'create', resource: 'medical_record', resourceId: created.id, resourceLabel: `${created.patient.name} · ${created.title}`, performedById: auth.userId, changes: { type: created.type, fileId: file.id } }, meta);
      await recordPublished(tx, created);
      return created;
    });
    requestOutboxPublish();
    return toMedicalRecord(row);
  },

  /** GET /medical-records/:id/download (admin, family). Family: published and their patient, else 404. Audited. */
  async download(auth: AuthContext, id: string, meta: RequestMeta): Promise<SignedUrl> {
    const db = getDb();
    const row = await db.medicalRecord.findFirst({ where: auth.role === 'family' ? { AND: [{ id }, familyRecordGate(auth.userId)] } : { id }, select: recordSelect });
    if (!row || (auth.role === 'family' && row.status !== 'approved')) throw notFound();
    return auditedDownload(auth, row.upload, { resource: 'medical_record', id: row.id, label: `${row.patient.name} · ${row.title}`, patientId: row.patientId }, meta);
  },
};

/* ───────────── Routes ───────────── */

const list: RequestHandler = async (req, res) => {
  const { items, pagination: p } = await medicalRecordsService.list(authOf(req), parse(recordListQuery, req.query));
  sendPage(res, items, p);
};
const create: RequestHandler = async (req, res) => {
  sendData(res, await medicalRecordsService.create(authOf(req), parse(recordCreateBody, req.body), metaOf(req)), 201);
};
const download: RequestHandler = async (req, res) => {
  sendData(res, await medicalRecordsService.download(authOf(req), idParam(req.params), metaOf(req)));
};

export function registerMedicalRecordRoutes(api: ContractRouter): void {
  api.get('/medical-records', list).post('/medical-records', create).get('/medical-records/:id/download', download);
}
