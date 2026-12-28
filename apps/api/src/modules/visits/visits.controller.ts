import type { RequestHandler } from 'express';
import { ADMIN_ROLES, STAFF_ROLES } from '@fc/contracts';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { visitAttendance } from './visit-attendance';
import { visitScheduling } from './visit-scheduling';
import { adminVisitQuery, calendarQuery, cancelBody, checkInBody, familyVisitQuery, overlapQuery, staffVisitQuery, visitCreateBody } from './visits.schemas';
import { visitsService as svc } from './visits.service';

const isAdmin = (role: string) => (ADMIN_ROLES as readonly string[]).includes(role);
const isStaff = (role: string) => (STAFF_ROLES as readonly string[]).includes(role);

export const visitsController = {
  /** One path, three views (the registry gives the query and response per caller). */
  list: (async (req, res) => {
    const auth = authOf(req);
    if (isAdmin(auth.role)) {
      const { items, pagination } = await svc.adminList(parse(adminVisitQuery, req.query));
      return sendPage(res, items, pagination);
    }
    if (isStaff(auth.role)) {
      const { items, pagination } = await svc.staffList(auth, parse(staffVisitQuery, req.query));
      return sendPage(res, items, pagination);
    }
    const { items, pagination } = await svc.familyList(auth, parse(familyVisitQuery, req.query));
    return sendPage(res, items, pagination);
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    sendData(res, await visitScheduling.create(authOf(req), parse(visitCreateBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    sendData(res, await svc.detail(authOf(req), idParam(req.params)));
  }) satisfies RequestHandler,

  cancel: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await visitScheduling.cancel(authOf(req), id, parse(cancelBody, req.body).reason, metaOf(req)));
  }) satisfies RequestHandler,

  checkIn: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await visitAttendance.checkIn(authOf(req), id, parse(checkInBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,

  checkOut: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await visitAttendance.checkOut(authOf(req), id, parse(checkInBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,

  calendar: (async (req, res) => {
    sendData(res, await svc.calendar(authOf(req), parse(calendarQuery, req.query)));
  }) satisfies RequestHandler,

  checkOverlap: (async (req, res) => {
    sendData(res, await svc.checkOverlap(parse(overlapQuery, req.query)));
  }) satisfies RequestHandler,

  live: (async (_req, res) => {
    sendData(res, await svc.live());
  }) satisfies RequestHandler,
};
