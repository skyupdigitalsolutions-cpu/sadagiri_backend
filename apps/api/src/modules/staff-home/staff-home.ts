import type { RequestHandler } from 'express';
import type { StaffHome } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { ContractRouter } from '../../common/contract-router';
import { authOf, type AuthContext } from '../../common/context';
import { sendData } from '../../common/http';
import { istDate } from '../../common/utils/ist';
import { staffVisitSelect, toStaffVisit, visitStart } from '../visits/visit.serializer';
import { tasksForVisit } from '../visits/visit-tasks';

/**
 * GET /staff/home (care-mobile Home), as care-mobile's mock builds it: today's own visits by start time,
 * counts per status (completed, in progress = pending, scheduled = upcoming), the visit in progress, own
 * rejected updates waiting for a fix, and unread counts (conversations, notifications).
 */
export const staffHomeService = {
  async home(auth: AuthContext): Promise<StaffHome> {
    const db = getDb();
    const [visits, rejected, messages, notifications] = await Promise.all([
      db.visit.findMany({ where: { caretakerId: auth.userId, date: istDate() }, orderBy: [{ startTime: 'asc' }, { id: 'asc' }], select: staffVisitSelect }),
      db.careUpdate.findMany({
        where: { caretakerId: auth.userId, status: 'rejected' },
        orderBy: { reviewedAt: 'desc' },
        take: 20,
        select: { id: true, rejectionReason: true, visitDate: true, patient: { select: { id: true, name: true } }, visit: { select: { date: true, startTime: true } } },
      }),
      db.conversationParticipant.aggregate({ where: { userId: auth.userId }, _sum: { unreadCount: true } }),
      db.notification.count({ where: { recipientId: auth.userId, read: false } }),
    ]);
    const todayVisits = await Promise.all(visits.map(async (v) => (v.status === 'in_progress' ? toStaffVisit(v, (await tasksForVisit(db, v)).tasks.length) : toStaffVisit(v))));
    const count = (s: string) => visits.filter((v) => v.status === s).length;
    return {
      stats: { completed: count('completed'), pending: count('in_progress'), upcoming: count('scheduled') },
      currentVisit: todayVisits.find((v) => v.status === 'in_progress') ?? null,
      todayVisits,
      needsChanges: rejected.map((u) => ({
        _id: u.id,
        patient: { _id: u.patient.id, name: u.patient.name },
        visitDate: (u.visit ? visitStart(u.visit) : u.visitDate).toISOString(),
        reason: u.rejectionReason,
      })),
      unread: { messages: messages._sum.unreadCount ?? 0, notifications },
    };
  },
};

const home: RequestHandler = async (req, res) => {
  sendData(res, await staffHomeService.home(authOf(req)));
};

export function registerStaffHomeRoutes(api: ContractRouter): void {
  api.get('/staff/home', home);
}
