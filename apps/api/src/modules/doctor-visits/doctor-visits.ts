import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { DoctorVisitRecord } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import { authOf, metaOf, type AuthContext, type RequestMeta } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { AppError, notFound } from '../../common/errors';
import { sendData } from '../../common/http';
import { isUuid } from '../../common/schemas';
import { IST_OFFSET_MS, isoDay } from '../../common/utils/ist';
import { parse } from '../../common/validation';
import { signedUrlOrNull } from '../../infra/storage/storage';
import { assignedTo } from '../patients/patients.repository';
import { uploadClaims } from '../uploads/uploads.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
/** Clock skew allowed between the phone and the server when the visit is recorded "now". */
const FUTURE_SKEW_MS = 10 * 60_000;
const istDayOf = (at: Date) => new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** DoctorVisitRequest; the rules are the shared doctorVisitSchema's (care-mobile sends visitAt as one instant). */
export const doctorVisitBody = z
  .object({
    patientId: z.string({ message: 'doctorVisit.patient' }).trim().min(1, 'doctorVisit.patient'),
    visitAt: z
      .string({ message: 'doctorVisit.date' })
      .trim()
      .refine((v) => !Number.isNaN(Date.parse(v)), 'doctorVisit.date')
      .transform((v) => new Date(v))
      .refine((d) => d.getTime() <= Date.now() + FUTURE_SKEW_MS, 'doctorVisit.future'),
    reason: z.string({ message: 'doctorVisit.reason' }).trim().min(5, 'doctorVisit.reason').max(500, 'doctorVisit.reason'),
    notes: z.string({ message: 'doctorVisit.notes' }).trim().min(10, 'doctorVisit.notes').max(5000, 'doctorVisit.notes'),
    followUpDate: z.string({ message: 'doctorVisit.followUp' }).trim().refine(validDay, 'doctorVisit.followUp'),
    attachmentIds: z.array(z.string().trim()).max(5, 'doctorVisit.attachments').default([]),
  })
  .refine((b) => b.followUpDate > istDayOf(b.visitAt), { path: ['followUpDate'], message: 'doctorVisit.followUpAfter' })
  .refine((b) => new Set(b.attachmentIds).size === b.attachmentIds.length, { path: ['attachmentIds'], message: 'doctorVisit.attachmentMissing' });
type DoctorVisitInput = z.output<typeof doctorVisitBody>;

const recordSelect = {
  id: true,
  visitAt: true,
  reason: true,
  notes: true,
  followUpDate: true,
  createdAt: true,
  patient: { select: { id: true, name: true } },
  doctor: { select: { id: true, name: true } },
  attachments: { orderBy: { id: 'asc' }, select: { upload: { select: { id: true, storageKey: true, mimeType: true, fileName: true } } } },
} as const satisfies Prisma.DoctorVisitRecordSelect;
type RecordRow = Prisma.DoctorVisitRecordGetPayload<{ select: typeof recordSelect }>;

async function toDoctorVisitRecord(row: RecordRow): Promise<DoctorVisitRecord> {
  return {
    _id: row.id,
    patient: { _id: row.patient.id, name: row.patient.name },
    doctor: { _id: row.doctor.id, name: row.doctor.name },
    visitAt: row.visitAt.toISOString(),
    reason: row.reason,
    notes: row.notes,
    followUpDate: row.followUpDate ? isoDay(row.followUpDate) : '',
    attachments: await Promise.all(row.attachments.map(async ({ upload }) => ({ _id: upload.id, name: upload.fileName, url: (await signedUrlOrNull(upload)) ?? '', type: upload.mimeType }))),
    createdAt: row.createdAt.toISOString(),
  };
}

export const doctorVisitsService = {
  /**
   * POST /doctor-visits: a doctor records a visit to a patient they are assigned to now (404 otherwise).
   * Attachments are `doctor_visit_attachment` uploads by the same doctor, not attached yet. Nobody is notified
   * (care-mobile's mock); an audit row is written.
   */
  async create(auth: AuthContext, input: DoctorVisitInput, meta: RequestMeta): Promise<DoctorVisitRecord> {
    const db = getDb();
    const patientId = isUuid(input.patientId) ? input.patientId.toLowerCase() : null;
    const patient = patientId ? await db.patient.findFirst({ where: { id: patientId, ...assignedTo(auth.userId) }, select: { id: true, name: true } }) : null;
    if (!patient) throw notFound('Patient not found');
    const id = await db.$transaction(async (tx) => {
      const files: string[] = [];
      for (const fileId of input.attachmentIds) {
        const f = await uploadClaims.require(tx, fileId, { ownerId: auth.userId, contexts: ['doctor_visit_attachment'], field: 'attachmentIds', errorKey: 'doctorVisit.attachmentMissing' });
        files.push(f.id);
      }
      if (files.length) await uploadClaims.attach(tx, files, auth.userId);
      const row = await tx.doctorVisitRecord.create({
        data: {
          patientId: patient.id,
          doctorId: auth.userId,
          visitAt: input.visitAt,
          reason: input.reason,
          notes: input.notes,
          followUpDate: new Date(`${input.followUpDate}T00:00:00Z`),
          attachments: { create: files.map((uploadId) => ({ uploadId })) },
        },
        select: { id: true },
      });
      await writeAudit(
        tx,
        { action: 'create', resource: 'doctor_visit', resourceId: row.id, resourceLabel: `${patient.name} · ${istDayOf(input.visitAt)}`, performedById: auth.userId, changes: { patientId: patient.id, visitAt: input.visitAt.toISOString(), followUpDate: input.followUpDate, attachments: files.length } },
        meta,
      );
      return row.id;
    });
    const row = await db.doctorVisitRecord.findUnique({ where: { id }, select: recordSelect });
    if (!row) throw new AppError('SERVER_ERROR', 'The visit record was not found after saving');
    return toDoctorVisitRecord(row);
  },
};

const create: RequestHandler = async (req, res) => {
  sendData(res, await doctorVisitsService.create(authOf(req), parse(doctorVisitBody, req.body), metaOf(req)), 201);
};

export function registerDoctorVisitRoutes(api: ContractRouter): void {
  api.post('/doctor-visits', create);
}
