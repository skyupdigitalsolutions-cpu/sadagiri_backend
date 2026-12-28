import type { RequestHandler } from 'express';
import type { DoctorHome } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { ContractRouter } from '../../common/contract-router';
import { authOf, type AuthContext } from '../../common/context';
import { sendData } from '../../common/http';
import { IST_OFFSET_MS, istDate, istMonthBounds } from '../../common/utils/ist';
import { assignedTo } from '../patients/patients.repository';
import { visitStart } from '../visits/visit.serializer';

const DAY_MS = 86_400_000;
const UPCOMING_DAYS = 14;
const UPCOMING_MAX = 10;
const areaOf = (p: { addressArea: string | null; addressCity: string | null }) => p.addressArea ?? p.addressCity ?? '';
/** Visit purpose: what the admin wrote when scheduling it (visits.internal_notes; staff may see it). */
const reasonOf = (v: { internalNotes: string | null }) => v.internalNotes ?? '';

/**
 * GET /doctor/home (care-mobile, doctor), as care-mobile's mock builds it:
 * - openEmergencies: open / assigned / in-progress emergencies of patients assigned to the doctor, newest first;
 * - todayVisits / upcoming: the doctor's own visits (visits.caretaker_id = doctor) today, and scheduled in the
 *   next 14 days;
 * - prescriptions: uploaded this IST month, pending, rejected (needs correction);
 * - unread messages and notifications.
 */
export const doctorHomeService = {
  async home(auth: AuthContext): Promise<DoctorHome> {
    const db = getDb();
    const today = istDate();
    // istMonthBounds gives IST calendar dates; created_at is an instant, so shift them to IST midnight.
    const [monthStart, monthEnd] = istMonthBounds().map((d) => new Date(d.getTime() - IST_OFFSET_MS)) as [Date, Date];
    const patientSelect = { id: true, name: true, addressArea: true, addressCity: true } as const;
    const visitSelect = { id: true, date: true, startTime: true, internalNotes: true, patient: { select: patientSelect } } as const;
    const [emergencies, todays, upcoming, thisMonth, pending, needsCorrection, messages, notifications] = await Promise.all([
      db.alert.findMany({
        where: { source: 'emergency', status: { in: ['open', 'assigned', 'in_progress'] }, patient: assignedTo(auth.userId) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
        select: { id: true, title: true, createdAt: true, patient: { select: patientSelect }, reportedBy: { select: { id: true, name: true, role: true, mobile: true } } },
      }),
      db.visit.findMany({ where: { caretakerId: auth.userId, date: today, status: { in: ['scheduled', 'in_progress', 'completed'] } }, orderBy: [{ startTime: 'asc' }, { id: 'asc' }], select: visitSelect }),
      db.visit.findMany({
        where: { caretakerId: auth.userId, status: 'scheduled', date: { gt: today, lte: new Date(today.getTime() + UPCOMING_DAYS * DAY_MS) } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }, { id: 'asc' }],
        take: UPCOMING_MAX,
        select: visitSelect,
      }),
      db.prescription.count({ where: { doctorId: auth.userId, createdAt: { gte: monthStart, lt: monthEnd } } }),
      db.prescription.count({ where: { doctorId: auth.userId, status: 'pending' } }),
      db.prescription.count({ where: { doctorId: auth.userId, status: 'rejected' } }),
      db.conversationParticipant.aggregate({ where: { userId: auth.userId }, _sum: { unreadCount: true } }),
      db.notification.count({ where: { recipientId: auth.userId, read: false } }),
    ]);
    return {
      openEmergencies: emergencies.map((e) => ({
        _id: e.id,
        patient: { _id: e.patient.id, name: e.patient.name, area: areaOf(e.patient) },
        reportedBy: { _id: e.reportedBy.id, name: e.reportedBy.name, role: e.reportedBy.role, mobile: e.reportedBy.mobile },
        createdAt: e.createdAt.toISOString(),
        title: e.title,
      })),
      todayVisits: todays.map((v) => ({ _id: v.id, patient: { _id: v.patient.id, name: v.patient.name, area: areaOf(v.patient) }, at: visitStart(v).toISOString(), reason: reasonOf(v) })),
      upcoming: upcoming.map((v) => ({ _id: v.id, patient: { _id: v.patient.id, name: v.patient.name }, at: visitStart(v).toISOString(), reason: reasonOf(v) })),
      prescriptions: { thisMonth, pending, needsCorrection },
      unread: { messages: messages._sum.unreadCount ?? 0, notifications },
    };
  },
};

const home: RequestHandler = async (req, res) => {
  sendData(res, await doctorHomeService.home(authOf(req)));
};

export function registerDoctorHomeRoutes(api: ContractRouter): void {
  api.get('/doctor/home', home);
}
