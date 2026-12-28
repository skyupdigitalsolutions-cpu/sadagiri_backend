import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { FamilyDashboard } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { ContractRouter } from '../../common/contract-router';
import { authOf, type AuthContext } from '../../common/context';
import { notFound } from '../../common/errors';
import { sendData } from '../../common/http';
import { isUuid } from '../../common/schemas';
import { istDate, isoDay } from '../../common/utils/ist';
import { parse } from '../../common/validation';
import { signedUrlOrNull, storedFileSelect } from '../../infra/storage/storage';
import { careUpdateSelect, toFamilyCareUpdate } from '../care-updates/care-updates.serializer';
import { familyGate } from '../care-updates/care-updates.service';
import { toFamilyVisit, visitClock, visitStart } from '../visits/visit.serializer';
import { familyCanSee, familyVisitSelect } from '../visits/visits.repository';

export const familyDashboardQuery = z.object({ patientId: z.string().optional() });

/**
 * GET /family/dashboard: the family home, under the approval gate (ADR 0010/0012):
 * - patient: the one linked patient (another patientId → 404);
 * - nextVisit: the next scheduled or in-progress visit (family view: no internal notes);
 * - latestCareUpdate: the latest **approved** update only (familyGate + the family serializer);
 * - unreadMessages: the member's own conversations;
 * - activeAlerts: open / assigned / in-progress **concerns raised in an approved care update**. Emergencies and
 *   concerns of pending or rejected updates never reach a family (alerts are not otherwise family-visible).
 */
export const familyDashboardService = {
  async dashboard(auth: AuthContext, patientId: string | undefined): Promise<FamilyDashboard> {
    const db = getDb();
    if (patientId !== undefined && !isUuid(patientId)) throw notFound();
    const patient = await db.patient.findFirst({
      where: { ...(patientId ? { id: patientId.toLowerCase() } : {}), ...familyCanSee(auth.userId) },
      select: { id: true, name: true, patientCode: true, dateOfBirth: true, gender: true, photoUpload: { select: storedFileSelect } },
    });
    if (!patient) throw notFound('Patient not found');

    const today = istDate();
    const clock = await visitClock();
    const [visits, latest, alerts, unread, latestConv] = await Promise.all([
      db.visit.findMany({
        where: { patientId: patient.id, patient: familyCanSee(auth.userId), status: { in: ['scheduled', 'in_progress'] }, date: { gte: today } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }, { id: 'asc' }],
        take: 5,
        select: familyVisitSelect,
      }),
      db.careUpdate.findFirst({
        where: { AND: [{ patientId: patient.id }, familyGate(auth.userId)] },
        orderBy: [{ visitDate: 'desc' }, { submittedAt: 'desc' }, { id: 'desc' }],
        select: careUpdateSelect,
      }),
      db.alert.findMany({
        where: { patientId: patient.id, source: 'concern', status: { in: ['open', 'assigned', 'in_progress'] }, careUpdate: familyGate(auth.userId) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
        select: { id: true, severity: true, title: true, description: true, createdAt: true },
      }),
      db.conversationParticipant.aggregate({ where: { userId: auth.userId }, _sum: { unreadCount: true } }),
      db.conversationParticipant.findFirst({
        where: { userId: auth.userId, unreadCount: { gt: 0 }, conversation: { lastMessageAt: { not: null } } },
        orderBy: { conversation: { lastMessageAt: 'desc' } },
        select: { conversation: { select: { id: true, lastMessageAt: true, lastMessagePreview: true, lastSender: { select: { name: true } } } } },
      }),
    ]);
    // A visit earlier today that has already ended (still "scheduled" because it was missed) is not "next".
    const next = visits.find((v) => v.status === 'in_progress' || visitStart(v).getTime() + clock.graceMs >= clock.now) ?? null;
    const c = latestConv?.conversation;
    return {
      patient: { _id: patient.id, name: patient.name, patientCode: patient.patientCode, dateOfBirth: isoDay(patient.dateOfBirth), gender: patient.gender, photoUrl: await signedUrlOrNull(patient.photoUpload) },
      nextVisit: next ? toFamilyVisit(next, clock) : null,
      latestCareUpdate: latest && latest.status === 'approved' ? await toFamilyCareUpdate(latest) : null,
      unreadMessages: {
        count: unread._sum.unreadCount ?? 0,
        latest: c && c.lastMessageAt ? { conversationId: c.id, sender: c.lastSender?.name ?? '', body: c.lastMessagePreview ?? '', at: c.lastMessageAt.toISOString() } : null,
      },
      activeAlerts: alerts.map((a) => ({ _id: a.id, severity: a.severity, title: a.title, description: a.description, reportedAt: a.createdAt.toISOString() })),
    };
  },
};

const dashboard: RequestHandler = async (req, res) => {
  sendData(res, await familyDashboardService.dashboard(authOf(req), parse(familyDashboardQuery, req.query).patientId));
};

export function registerFamilyDashboardRoutes(api: ContractRouter): void {
  api.get('/family/dashboard', dashboard);
}
