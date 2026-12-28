import type {
  AssignedPatient,
  CareTeam,
  CheckDuplicateResponse,
  CheckMobileResponse,
  Pagination,
  PatientDetail,
  PatientListItem,
  PatientOption,
  StaffPatientProfile,
  Visit,
  VitalsRecord,
} from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid, sortOf } from '../../common/schemas';
import { istDate, istInstant } from '../../common/utils/ist';
import type { Prisma } from '../../generated/prisma/client';
import { settingsService } from '../settings/settings.service';
import { toVisit, visitClock, visitEnd } from '../visits/visit.serializer';
import { patientsRepository as repo, type PatientSortField } from './patients.repository';
import type { PatientInput, PatientListFilters } from './patients.schemas';
import {
  nextStart,
  toAssignedPatient,
  toCareTeam,
  toPatientDetail,
  toPatientListItem,
  toPatientOption,
  toStaffPatientProfile,
  toVitals,
} from './patients.serializer';

const DAY_MS = 24 * 60 * 60 * 1000;
const SORTS: readonly PatientSortField[] = ['name', 'age', 'status', 'createdAt', 'code'];

/** PatientUpsertRequest → columns. The date of birth is a calendar date (YYYY-MM-DD). */
function columns(input: PatientInput) {
  return {
    name: input.name,
    dateOfBirth: new Date(`${input.dateOfBirth.slice(0, 10)}T00:00:00Z`),
    gender: input.gender,
    contactNumber: input.contactNumber,
    addressStreet: input.address.street,
    addressCity: input.address.city,
    addressState: input.address.state,
    addressPincode: input.address.pinCode,
    emergencyContactName: input.emergencyContact.name,
    emergencyContactMobile: input.emergencyContact.number,
    medicalConditions: input.medicalConditions?.trim() || null,
    allergies: input.allergies?.trim() || null,
  } satisfies Prisma.PatientUncheckedUpdateManyInput;
}

type Columns = ReturnType<typeof columns>;

/** Field-level differences for the audit record (dates as YYYY-MM-DD). */
function diff(before: Columns, after: Columns): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(after) as Array<keyof Columns>) {
    const a = before[key] instanceof Date ? (before[key] as Date).toISOString().slice(0, 10) : before[key];
    const b = after[key] instanceof Date ? (after[key] as Date).toISOString().slice(0, 10) : after[key];
    if (a !== b) out[key] = { from: a ?? null, to: b ?? null };
  }
  return out;
}

async function assertUnique(input: PatientInput, excludeId?: string): Promise<void> {
  const db = getDb();
  const same = await repo.findSameNameAndDob(db, input.name, columns(input).dateOfBirth, excludeId);
  if (same) {
    throw new AppError('DUPLICATE_PATIENT', 'A patient with this name and date of birth already exists', {
      details: { match: { _id: same.id, name: same.name, dateOfBirth: same.dateOfBirth.toISOString() } },
    });
  }
  if (await repo.contactNumberUsed(db, input.contactNumber, excludeId)) {
    throw new AppError('VALIDATION_ERROR', 'This contact number is already used by another patient', { fieldErrors: { contactNumber: 'mobile.taken' } });
  }
}

async function detail(id: string): Promise<PatientDetail> {
  const db = getDb();
  const row = await repo.findDetail(db, id);
  if (!row) throw notFound();
  const stats = await repo.visitStats(db, id, istDate());
  return toPatientDetail(row, {
    visitCount: stats.visitCount,
    lastVisitAt: stats.last ? (stats.last.checkOutAt ?? istInstant(stats.last.date, stats.last.endTime)) : null,
    nextVisitAt: nextStart(stats.upcoming),
  });
}

export const patientsService = {
  async list(f: PatientListFilters): Promise<{ items: PatientListItem[]; pagination: Pagination }> {
    const sort = sortOf(f.sort, SORTS, { field: 'name', dir: 'asc' });
    const { rows, total } = await repo.list(getDb(), f, sort, f.page, f.limit);
    return { items: rows.map(toPatientListItem), pagination: pagination(f.page, f.limit, total) };
  },

  /** Admin: PatientDetail. Staff: their StaffPatientProfile, only while assigned (404 otherwise). */
  async get(auth: AuthContext, id: string): Promise<PatientDetail | StaffPatientProfile> {
    if (auth.role === 'super_admin' || auth.role === 'admin') return detail(id);
    const db = getDb();
    const row = await repo.findForStaff(db, id, auth.userId);
    if (!row) throw notFound();
    return toStaffPatientProfile(row, await repo.recentVisits(db, id, istDate()));
  },

  async create(auth: AuthContext, input: PatientInput, meta: RequestMeta): Promise<PatientDetail> {
    await assertUnique(input);
    const id = await getDb().$transaction(async (tx) => {
      const { id: created } = await repo.create(tx, { ...columns(input), createdById: auth.userId });
      await writeAudit(tx, { action: 'create', resource: 'patient', resourceId: created, resourceLabel: input.name, performedById: auth.userId }, meta);
      return created;
    });
    return detail(id);
  },

  /** Optimistic locking: the caller sends the version it edited; someone saved in between → VERSION_CONFLICT. */
  async update(auth: AuthContext, id: string, input: PatientInput, version: number | undefined, meta: RequestMeta): Promise<PatientDetail> {
    if (version === undefined) throw new AppError('VALIDATION_ERROR', 'version is required', { fieldErrors: { version: 'required' } });
    const db = getDb();
    const current = await db.patient.findUnique({
      where: { id },
      select: {
        version: true,
        name: true,
        dateOfBirth: true,
        gender: true,
        contactNumber: true,
        addressStreet: true,
        addressCity: true,
        addressState: true,
        addressPincode: true,
        emergencyContactName: true,
        emergencyContactMobile: true,
        medicalConditions: true,
        allergies: true,
      },
    });
    if (!current) throw notFound();
    const stale = () => new AppError('VERSION_CONFLICT', 'This patient was changed by someone else. Refresh to see the latest details', { details: { currentVersion: current.version } });
    if (current.version !== version) throw stale();
    await assertUnique(input, id);

    const next = columns(input);
    const { version: _v, ...before } = current;
    const changes = diff(before as Columns, next);
    await db.$transaction(async (tx) => {
      if (!(await repo.updateIfVersion(tx, id, version, next))) throw stale();
      await writeAudit(tx, { action: 'update', resource: 'patient', resourceId: id, resourceLabel: input.name, performedById: auth.userId, changes: changes as Prisma.InputJsonObject }, meta);
    });
    return detail(id);
  },

  async checkMobile(number: string, excludeId?: string): Promise<CheckMobileResponse> {
    return { available: !(await repo.contactNumberUsed(getDb(), number, isUuid(excludeId) ? excludeId : undefined)) };
  },

  async checkDuplicate(name: string, dob: string, excludeId?: string): Promise<CheckDuplicateResponse> {
    const match = await repo.findSameNameAndDob(getDb(), name, new Date(`${dob}T00:00:00Z`), isUuid(excludeId) ? excludeId : undefined);
    return { duplicate: !!match, match: match ? { _id: match.id, name: match.name, dateOfBirth: match.dateOfBirth.toISOString() } : null };
  },

  async lookup(search: string): Promise<PatientOption[]> {
    return (await repo.lookup(getDb(), search)).map(toPatientOption);
  },

  async assigned(auth: AuthContext, q: string): Promise<AssignedPatient[]> {
    return (await repo.assignedTo(getDb(), auth.userId, q, istDate())).map((r) => toAssignedPatient(r));
  },

  /** Vitals of the last `days` days, from approved care updates. */
  async vitals(id: string, days: number): Promise<Array<VitalsRecord & { date: string }>> {
    const db = getDb();
    if (!(await repo.exists(db, id))) throw notFound();
    const from = new Date(istDate().getTime() - (days - 1) * DAY_MS);
    return (await repo.vitals(db, id, from)).map(toVitals);
  },

  /** Upcoming: not finished yet, soonest first. Past: ended (or closed), latest first. */
  async visits(id: string, scope: 'upcoming' | 'past', limit: number): Promise<Visit[]> {
    const db = getDb();
    if (!(await repo.exists(db, id))) throw notFound();
    const clock = await visitClock();
    const now = clock.now;
    const rows = await repo.visits(db, id, scope, istDate(), limit + 20);
    const closed = new Set(['completed', 'missed', 'cancelled']);
    const keep = rows.filter((v) => (scope === 'upcoming' ? visitEnd(v).getTime() > now : closed.has(v.status) || visitEnd(v).getTime() <= now));
    return keep.slice(0, limit).map((v) => toVisit(v, clock));
  },

  /** Family: who looks after their linked patient (404 for any other patient). */
  async careTeam(auth: AuthContext, patientId: string): Promise<CareTeam> {
    const row = await repo.careTeamForFamily(getDb(), patientId, auth.userId);
    if (!row) throw notFound();
    const { contacts } = await settingsService.appConfig();
    return toCareTeam(row.assignments, contacts.helpline, istDate());
  },
};
