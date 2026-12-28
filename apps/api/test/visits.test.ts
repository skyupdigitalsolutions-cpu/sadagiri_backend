import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';

const writeAudit = vi.hoisted(() => vi.fn());
const settings = vi.hoisted(() => ({ grace: 30, radius: 150, gps: true }));
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));
vi.mock('../src/modules/settings/settings.service', () => ({
  settingsService: {
    system: vi.fn(async () => ({ missedVisitGraceMinutes: settings.grace, checkInRadiusMeters: settings.radius })),
    appConfig: vi.fn(async () => ({ checkIn: { gpsEnabled: settings.gps, radiusMeters: settings.radius }, contacts: { helpline: '' } })),
    invalidate: vi.fn(),
  },
}));

const { fakeDb, resetFakeDb, outboxEvents, notifications } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { scheduleDates } = await import('../src/modules/visits/visit-scheduling');
const { applicableTasks, mondayOf } = await import('../src/modules/visits/visit-tasks');
const { distanceMeters } = await import('../src/modules/visits/visit-attendance');
const { sweepVisits } = await import('../src/modules/visits/visit-sweep');

const { app } = createApp();
const ME = '99999999-9999-4999-8999-999999999999';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const STAFF = '22222222-2222-4222-8222-222222222222';
const FAMILY = '33333333-3333-4333-8333-333333333333';
const VISIT = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const ADMIN_A = '66666666-6666-4666-8666-666666666666';
const ADMIN_B = '77777777-7777-4777-8777-777777777777';

/** 24 Dec 2026, 08:30 IST (Thursday). */
const NOW = new Date('2026-12-24T03:00:00Z');
const D = (day: string) => new Date(`${day}T00:00:00Z`);
const T = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
const api = (path: string) => `/api/v1${path}`;
async function as(role: UserRole, userId = ME) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}
const call = <T>(fn: { mock: { calls: unknown[][] } }, i = 0) => fn.mock.calls[i]![0] as T;

const patientRow = { id: PATIENT, name: 'Lakshmi Devi', status: 'active' };
const staffRow = (over: Record<string, unknown> = {}) => ({ id: STAFF, name: 'Asha Nair', role: 'caretaker', designation: 'caretaker', accountStatus: 'active', onLeaveUntil: null, ...over });
const visitRow = (over: Record<string, unknown> = {}) => ({
  id: VISIT,
  date: D('2026-12-24'),
  startTime: T('09:00'),
  endTime: T('10:00'),
  status: 'scheduled',
  checkInAt: null,
  checkOutAt: null,
  internalNotes: 'Gate code 1234',
  patient: { id: PATIENT, name: 'Lakshmi Devi' },
  caretaker: { id: STAFF, name: 'Asha Nair', role: 'caretaker' },
  ...over,
});
/** findOwn row (check-in / check-out / detail). */
const ownRow = (over: Record<string, unknown> = {}) => ({
  id: VISIT,
  patientId: PATIENT,
  date: D('2026-12-24'),
  startTime: T('09:00'),
  endTime: T('10:00'),
  status: 'scheduled',
  checkInAt: null,
  checkOutAt: null,
  version: 1,
  checkInLatitude: null,
  checkInLongitude: null,
  checkInDistanceM: null,
  withinRadius: null,
  checkOutLatitude: null,
  checkOutLongitude: null,
  careUpdates: [],
  caretaker: { id: ME, name: 'Asha Nair' },
  patient: {
    id: PATIENT,
    name: 'Lakshmi Devi',
    patientCode: 'P-1001',
    dateOfBirth: D('1948-03-14'),
    gender: 'female',
    addressStreet: '12, 4th Cross',
    addressArea: 'Malleshwaram',
    addressCity: 'Bengaluru',
    addressState: 'Karnataka',
    addressPincode: '560003',
    addressLandmark: null,
    latitude: { toNumber: () => 13.0035 },
    longitude: { toNumber: () => 77.5709 },
    medicalConditions: 'Type 2 diabetes',
    allergies: 'Penicillin',
  },
  ...over,
});
const createBody = (over: Record<string, unknown> = {}) => ({ patientId: PATIENT, caretakerId: STAFF, date: '2026-12-24', startTime: '09:00', endTime: '10:00', notes: 'Bring the BP cuff', ...over });

function scheduling() {
  fakeDb.patient.findUnique.mockResolvedValue(patientRow);
  fakeDb.user.findFirst.mockResolvedValue(staffRow());
  fakeDb.visit.createManyAndReturn.mockImplementation(async (args: { data: Array<{ date: Date }> }) => args.data.map((d, i) => ({ id: i === 0 ? VISIT : `00000000-0000-4000-8000-00000000000${i}`, date: d.date })));
  fakeDb.visit.findUniqueOrThrow.mockResolvedValue(visitRow());
  fakeDb.familyLink.findMany.mockResolvedValue([{ familyUserId: FAMILY }]);
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
  Object.assign(settings, { grace: 30, radius: 150, gps: true });
});

/* ───────────── Pure rules ───────────── */
describe('schedule rules', () => {
  const days = (ds: Date[]) => ds.map((d) => d.toISOString().slice(0, 10));
  it('daily, weekdays (Mon–Fri) and weekly up to and including "until"', () => {
    expect(days(scheduleDates('2026-12-24', null))).toEqual(['2026-12-24']);
    expect(days(scheduleDates('2026-12-24', { frequency: 'daily', until: '2026-12-27' }))).toEqual(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']);
    expect(days(scheduleDates('2026-12-24', { frequency: 'weekdays', until: '2026-12-31' }))).toEqual(['2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']);
    expect(days(scheduleDates('2026-12-24', { frequency: 'weekly', until: '2027-01-14' }))).toEqual(['2026-12-24', '2026-12-31', '2027-01-07', '2027-01-14']);
  });

  it('tasks by frequency: daily on the first visit of the day, weekly on the first of the week, as_needed never required', () => {
    const t = (id: string, frequency: string, required = true) => ({ id, title: id, category: 'personal_care' as const, frequency: frequency as 'daily', instructions: null, required });
    const tasks = [t('each', 'every_visit'), t('day', 'daily'), t('week', 'weekly'), t('maybe', 'as_needed')];
    expect(applicableTasks(tasks, { firstOfDay: true, firstOfWeek: true }).map((x) => x._id)).toEqual(['each', 'day', 'week', 'maybe']);
    expect(applicableTasks(tasks, { firstOfDay: true, firstOfWeek: false }).map((x) => x._id)).toEqual(['each', 'day', 'maybe']);
    expect(applicableTasks(tasks, { firstOfDay: false, firstOfWeek: false }).map((x) => [x._id, x.required])).toEqual([['each', true], ['maybe', false]]);
    expect(mondayOf(D('2026-12-27')).toISOString().slice(0, 10)).toBe('2026-12-21');
  });

  it('distance in metres', () => {
    expect(distanceMeters({ lat: 13.0035, lng: 77.5709 }, { lat: 13.0035, lng: 77.5709 })).toBe(0);
    expect(distanceMeters({ lat: 13.0035, lng: 77.5709 }, { lat: 13.0053, lng: 77.5709 })).toBeGreaterThan(190);
  });
});

/* ───────────── POST /visits ───────────── */
describe('POST /visits', () => {
  it('schedules a visit, opens the assignment (role = designation) and tells staff, family and admins', async () => {
    scheduling();
    fakeDb.user.findFirst.mockResolvedValue(staffRow({ role: 'nurse', designation: 'nurse' }));
    const res = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ created: 1, first: { _id: VISIT, start: '2026-12-24T03:30:00.000Z', end: '2026-12-24T04:30:00.000Z', status: 'scheduled' } });

    const rows = call<{ data: Array<Record<string, unknown>> }>(fakeDb.visit.createManyAndReturn).data;
    expect(rows).toEqual([{ patientId: PATIENT, caretakerId: STAFF, date: D('2026-12-24'), startTime: T('09:00'), endTime: T('10:00'), recurrenceId: null, internalNotes: 'Bring the BP cuff', createdById: ME }]);
    expect(fakeDb.patientAssignment.createMany).toHaveBeenCalledWith({ data: [{ patientId: PATIENT, staffId: STAFF, role: 'nurse', assignedById: ME }], skipDuplicates: true });

    const events = outboxEvents();
    expect(events).toContainEqual(['care-team:changed', expect.objectContaining({ to: [`patient:${PATIENT}:family`] })]);
    expect(events).toContainEqual(['visit:scheduled', { to: [`user:${STAFF}`, `patient:${PATIENT}:family`, 'role:admin'], data: { visitId: VISIT, patientId: PATIENT } }]);
    expect(notifications()).toEqual([
      expect.objectContaining({ recipientId: STAFF, type: 'visit_scheduled', title: 'New visit scheduled: Lakshmi Devi on 24 Dec 2026 at 9:00 AM', link: `visit/${VISIT}` }),
      expect.objectContaining({ recipientId: FAMILY, type: 'visit_scheduled', title: 'New visit scheduled for Lakshmi Devi on 24 Dec 2026' }),
    ]);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resource: 'visit', resourceId: VISIT, changes: { count: 1, assigned: true } });
  });

  it('an existing assignment is left as it is (no care-team event)', async () => {
    scheduling();
    fakeDb.patientAssignment.createMany.mockResolvedValue({ count: 0 });
    await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody());
    expect(outboxEvents().map(([e]) => e)).not.toContain('care-team:changed');
  });

  it('recurring: one row per date sharing a recurrence id, in one transaction', async () => {
    scheduling();
    const res = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody({ recurring: { frequency: 'weekdays', until: '2026-12-31' } }));
    expect(res.status).toBe(201);
    expect(res.body.data.created).toBe(6);
    const rows = call<{ data: Array<{ recurrenceId: string; date: Date }> }>(fakeDb.visit.createManyAndReturn).data;
    expect(new Set(rows.map((r) => r.recurrenceId)).size).toBe(1);
    expect(rows[0]!.recurrenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fakeDb.$transaction).toHaveBeenCalledTimes(1);
    expect(notifications()[0]).toMatchObject({ body: 'Repeats on weekdays until 31 Dec 2026 (6 visits).' });
  });

  it('overlap on any date of a series → VISIT_OVERLAP with the dates, and nothing is created', async () => {
    scheduling();
    fakeDb.visit.findMany.mockResolvedValueOnce([{ id: OTHER, date: D('2026-12-26'), startTime: T('09:30'), endTime: T('10:30'), patient: { name: 'Ramesh Gowda' } }]);
    const res = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody({ recurring: { frequency: 'daily', until: '2026-12-30' } }));
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'VISIT_OVERLAP', details: { dates: ['2026-12-26'], visit: { _id: OTHER, patient: 'Ramesh Gowda', start: '2026-12-26T04:00:00.000Z' } } });
    // The clash query covers every date, live visits only, overlapping times.
    expect(call<{ where: Record<string, unknown> }>(fakeDb.visit.findMany).where).toMatchObject({ caretakerId: STAFF, status: { in: ['scheduled', 'in_progress'] }, startTime: { lt: T('10:00') }, endTime: { gt: T('09:00') } });
    expect((call<{ where: { date: { in: Date[] } } }>(fakeDb.visit.findMany).where.date.in).length).toBe(7);
    expect(fakeDb.visit.createManyAndReturn).not.toHaveBeenCalled();
    expect(fakeDb.patientAssignment.createMany).not.toHaveBeenCalled();
  });

  it('single visit: the exclusion constraint (a race) → VISIT_OVERLAP', async () => {
    scheduling();
    fakeDb.visit.createManyAndReturn.mockRejectedValueOnce(new Error('conflicting key value violates exclusion constraint "visits_no_caretaker_overlap"'));
    fakeDb.visit.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: OTHER, date: D('2026-12-24'), startTime: T('09:30'), endTime: T('10:30'), patient: { name: 'Ramesh Gowda' } }]);
    const res = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody());
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'VISIT_OVERLAP', details: { dates: ['2026-12-24'] } });
  });

  it('the staff member must be active and not on leave on any of the dates', async () => {
    scheduling();
    fakeDb.user.findFirst.mockResolvedValue(staffRow({ onLeaveUntil: D('2026-12-25') }));
    const leave = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody({ recurring: { frequency: 'daily', until: '2026-12-27' } }));
    expect(leave.status).toBe(400);
    expect(leave.body.error).toMatchObject({ fieldErrors: { caretakerId: 'visit.caretakerUnavailable' }, details: { reason: 'on_leave', dates: ['2026-12-24', '2026-12-25'] } });

    fakeDb.user.findFirst.mockResolvedValue(staffRow({ accountStatus: 'deactivated' }));
    const inactive = await request(app).post(api('/visits')).set('Authorization', await as('admin')).send(createBody());
    expect(inactive.body.error).toMatchObject({ fieldErrors: { caretakerId: 'visit.caretakerUnavailable' }, details: { reason: 'inactive' } });
    expect(fakeDb.visit.createManyAndReturn).not.toHaveBeenCalled();
  });

  it('validation: end after start, repeat at most 90 days, not more than a day in the past', async () => {
    const auth = await as('admin');
    const bad = await request(app).post(api('/visits')).set('Authorization', auth).send(createBody({ endTime: '08:00', recurring: { frequency: 'daily', until: '2027-03-25' } }));
    expect(bad.body.error.fieldErrors).toEqual({ endTime: 'visit.endTime', 'recurring.until': 'visit.untilMax' });
    const past = await request(app).post(api('/visits')).set('Authorization', auth).send(createBody({ date: '2026-12-22' }));
    expect(past.body.error.fieldErrors).toEqual({ date: 'visit.past' });
  });
});

/* ───────────── Who sees what ───────────── */
describe('scope', () => {
  it('staff: someone else’s visit → 404 (the query is by id and caretaker)', async () => {
    const res = await request(app).get(api(`/visits/${VISIT}`)).set('Authorization', await as('caretaker'));
    expect(res.status).toBe(404);
    expect(call<{ where: unknown }>(fakeDb.visit.findFirst).where).toEqual({ id: VISIT, caretakerId: ME });
  });

  it('staff: own list only, with the scope in the query', async () => {
    await request(app).get(api('/visits')).query({ scope: 'today' }).set('Authorization', await as('nurse'));
    expect(call<{ where: { AND: unknown[] } }>(fakeDb.visit.findMany).where.AND).toEqual([{ caretakerId: ME }, { date: D('2026-12-24') }]);
  });

  it('family: a patient they are not linked to → 404', async () => {
    const res = await request(app).get(api('/visits')).query({ patientId: PATIENT, familyView: true, scope: 'upcoming' }).set('Authorization', await as('family'));
    expect(res.status).toBe(404);
    expect(call<{ where: unknown }>(fakeDb.patient.findFirst).where).toEqual({ id: PATIENT, familyLinks: { some: { familyUserId: ME, status: 'active' } } });
  });

  it('family: never internal notes; the approved care update is linked', async () => {
    fakeDb.patient.findFirst.mockResolvedValue({ id: PATIENT });
    fakeDb.visit.findMany.mockResolvedValue([{ ...visitRow({ status: 'completed' }), careUpdates: [{ id: 'cu-1' }] }]);
    fakeDb.visit.count.mockResolvedValue(1);
    const res = await request(app).get(api('/visits')).query({ patientId: PATIENT, scope: 'past', sort: 'date:desc' }).set('Authorization', await as('family'));
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ _id: VISIT, careUpdateId: 'cu-1', status: 'completed' });
    expect(res.body.data[0]).not.toHaveProperty('notes');
    expect(JSON.stringify(res.body)).not.toContain('Gate code');
    const args = call<{ where: Record<string, unknown>; select: Record<string, unknown> }>(fakeDb.visit.findMany);
    expect(args.where.patientId).toBe(PATIENT);
    expect(args.select).not.toHaveProperty('checkInLatitude');
  });

  it('family calendar: visits per day of the month', async () => {
    fakeDb.patient.findFirst.mockResolvedValue({ id: PATIENT });
    fakeDb.visit.findMany.mockResolvedValue([
      { date: D('2026-12-24'), status: 'completed' },
      { date: D('2026-12-24'), status: 'scheduled' },
      { date: D('2026-12-24'), status: 'scheduled' },
      { date: D('2026-12-26'), status: 'cancelled' },
    ]);
    const res = await request(app).get(api('/visits/calendar')).query({ patientId: PATIENT, month: 12, year: 2026 }).set('Authorization', await as('family'));
    expect(res.body.data).toEqual([
      { date: '2026-12-24', count: 3, statuses: ['completed', 'scheduled'] },
      { date: '2026-12-26', count: 1, statuses: ['cancelled'] },
    ]);
    expect(call<{ where: unknown }>(fakeDb.visit.findMany).where).toEqual({ patientId: PATIENT, date: { gte: D('2026-12-01'), lt: D('2027-01-01') } });
  });

  it('admin list: delayed = scheduled, no check-in, started more than the grace ago', async () => {
    fakeDb.visit.findMany.mockResolvedValue([visitRow({ startTime: T('07:30'), endTime: T('08:30') }), visitRow({ id: OTHER, startTime: T('08:15'), endTime: T('09:00') })]);
    const res = await request(app).get(api('/visits')).query({ from: '2026-12-24', to: '2026-12-24', limit: 2000 }).set('Authorization', await as('admin'));
    expect(res.body.data.map((v: { delayed: boolean }) => v.delayed)).toEqual([true, false]);
    expect(res.body.data[0].notes).toBe('Gate code 1234');
  });

  it('admin list: a range longer than 93 days → INVALID_DATE_RANGE', async () => {
    const res = await request(app).get(api('/visits')).query({ from: '2026-01-01', to: '2026-12-31' }).set('Authorization', await as('admin'));
    expect(res.body.error.code).toBe('INVALID_DATE_RANGE');
  });
});

/* ───────────── Detail with tasks ───────────── */
describe('GET /visits/:id', () => {
  it('tasks of the active plan for this visit: daily/weekly only on the first visit of the day/week', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ startTime: T('15:00'), endTime: T('16:00') }));
    fakeDb.carePlan.findMany.mockResolvedValue([
      {
        id: 'cp-1',
        name: 'Daily care',
        patientId: PATIENT,
        tasks: [
          { id: 't1', title: 'Check BP', category: 'vitals', frequency: 'every_visit', instructions: null, required: true },
          { id: 't2', title: 'Bath', category: 'personal_care', frequency: 'daily', instructions: null, required: true },
          { id: 't3', title: 'Nail care', category: 'personal_care', frequency: 'weekly', instructions: null, required: true },
          { id: 't4', title: 'Walk', category: 'mobility', frequency: 'as_needed', instructions: 'If weather allows', required: true },
        ],
      },
    ]);
    // An earlier visit the same morning already covered the daily and weekly tasks.
    fakeDb.visit.findMany.mockResolvedValue([{ id: OTHER, date: D('2026-12-24'), startTime: T('09:00') }]);
    fakeDb.patientAssignment.findFirst.mockResolvedValue({ staff: { id: STAFF, name: 'Dr Kavya Rao', mobile: '+919876500021', specialisation: 'Geriatrics' } });
    const res = await request(app).get(api(`/visits/${VISIT}`)).set('Authorization', await as('caretaker'));
    expect(res.status).toBe(200);
    expect(res.body.data.tasks.map((t: { _id: string; required: boolean }) => [t._id, t.required])).toEqual([['t1', true], ['t4', false]]);
    expect(res.body.data.carePlan).toEqual({ _id: 'cp-1', name: 'Daily care' });
    expect(res.body.data.assignedDoctor).toEqual({ _id: STAFF, name: 'Dr Kavya Rao', mobile: '+919876500021', specialization: 'Geriatrics' });
    expect(res.body.data.patient).toMatchObject({ _id: PATIENT, area: 'Malleshwaram', alerts: 'Allergies: Penicillin', location: { lat: 13.0035, lng: 77.5709 } });
    expect(res.body.data.visit).toMatchObject({ _id: VISIT, status: 'scheduled', progress: null });
    // Plans active on the visit's day.
    expect(call<{ where: Record<string, unknown> }>(fakeDb.carePlan.findMany).where).toMatchObject({ status: 'active', startDate: { lte: D('2026-12-24') } });
  });
});

/* ───────────── Cancel, check-in, check-out ───────────── */
describe('state checks', () => {
  it('cancel: scheduled only; a completed visit → VISIT_CLOSED, in progress → CONFLICT, a reason is required', async () => {
    const auth = await as('admin');
    expect((await request(app).put(api(`/visits/${VISIT}/cancel`)).set('Authorization', auth).send({ reason: '  ' })).body.error.fieldErrors).toEqual({ reason: 'required' });

    fakeDb.visit.findUnique.mockResolvedValue({ ...visitRow({ status: 'completed' }), caretakerId: STAFF, patientId: PATIENT });
    const done = await request(app).put(api(`/visits/${VISIT}/cancel`)).set('Authorization', auth).send({ reason: 'Family travelling' });
    expect(done.status).toBe(409);
    expect(done.body.error).toMatchObject({ code: 'VISIT_CLOSED', details: { status: 'completed' } });

    fakeDb.visit.findUnique.mockResolvedValue({ ...visitRow({ status: 'in_progress' }), caretakerId: STAFF, patientId: PATIENT });
    expect((await request(app).put(api(`/visits/${VISIT}/cancel`)).set('Authorization', auth).send({ reason: 'Family travelling' })).body.error.code).toBe('CONFLICT');
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('cancel: notifies staff and family with the reason and audits it', async () => {
    fakeDb.visit.findUnique.mockResolvedValue({ ...visitRow(), caretakerId: STAFF, patientId: PATIENT });
    fakeDb.familyLink.findMany.mockResolvedValue([{ familyUserId: FAMILY }]);
    const res = await request(app).put(api(`/visits/${VISIT}/cancel`)).set('Authorization', await as('admin')).send({ reason: 'Family travelling' });
    expect(res.body.data).toEqual({ status: 'cancelled' });
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith({ where: { id: VISIT, status: 'scheduled' }, data: { status: 'cancelled', cancellationReason: 'Family travelling', cancelledById: ME, version: { increment: 1 } } });
    expect(outboxEvents()).toContainEqual(['visit:cancelled', { to: [`user:${STAFF}`, `patient:${PATIENT}:family`, 'role:admin'], data: { visitId: VISIT, patientId: PATIENT } }]);
    expect(notifications()[1]).toMatchObject({ recipientId: FAMILY, title: 'Visit cancelled for Lakshmi Devi on 24 Dec 2026', body: 'The scheduled visit has been cancelled. Reason: Family travelling. Contact the care team for details.' });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'status_change', resource: 'visit', changes: { status: { from: 'scheduled', to: 'cancelled' }, reason: 'Family travelling' } });
  });

  it('check-in: inside the radius, event + audit; a second check-in returns the first unchanged', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(ownRow());
    const auth = await as('caretaker');
    const res = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T03:01:00Z', location: { lat: 13.0036, lng: 77.571, accuracy: 12 } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ at: '2026-12-24T03:01:00.000Z', withinRadius: true });
    expect(res.body.data.distanceMeters).toBeLessThan(150);
    expect(call<{ where: unknown; data: Record<string, unknown> }>(fakeDb.visit.updateMany).where).toEqual({ id: VISIT, status: 'scheduled', checkInAt: null });
    expect(outboxEvents()).toEqual([['visit:status-changed', { to: [`user:${ME}`, `patient:${PATIENT}:family`, 'role:admin'], data: { visitId: VISIT, patientId: PATIENT, status: 'in_progress' } }]]);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'status_change', changes: { status: { from: 'scheduled', to: 'in_progress' }, withinRadius: true } });

    vi.clearAllMocks();
    resetFakeDb();
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ status: 'in_progress', checkInAt: new Date('2026-12-24T03:01:00Z'), withinRadius: true, checkInDistanceM: 14 }));
    const again = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T03:40:00Z' });
    expect(again.body.data).toEqual({ at: '2026-12-24T03:01:00.000Z', withinRadius: true, distanceMeters: 14 });
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('check-in: outside the radius is flagged, not blocked; GPS off → no distance and no location stored', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(ownRow());
    const far = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', await as('caretaker')).send({ at: '2026-12-24T03:01:00Z', location: { lat: 13.02, lng: 77.59 } });
    expect(far.status).toBe(200);
    expect(far.body.data.withinRadius).toBe(false);

    resetFakeDb();
    settings.gps = false;
    fakeDb.visit.findFirst.mockResolvedValue(ownRow());
    const off = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', await as('caretaker')).send({ at: '2026-12-24T03:01:00Z', location: { lat: 13.02, lng: 77.59 } });
    expect(off.body.data).toEqual({ at: '2026-12-24T03:01:00.000Z', withinRadius: null, distanceMeters: null });
    expect(call<{ data: Record<string, unknown> }>(fakeDb.visit.updateMany).data).toMatchObject({ checkInLatitude: null, checkInLongitude: null, withinRadius: null });
  });

  it('check-in window: from 30 minutes before the start until the end; closed visits refused', async () => {
    const auth = await as('caretaker');
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ startTime: T('10:00'), endTime: T('11:00') }));
    const early = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T03:00:00Z' });
    expect(early.body.error).toMatchObject({ code: 'CONFLICT', details: { opensAt: '2026-12-24T04:00:00.000Z' } });

    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ date: D('2026-12-23') }));
    const late = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T03:00:00Z' });
    expect(late.body.error.code).toBe('VISIT_CLOSED');

    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ status: 'cancelled' }));
    expect((await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T03:01:00Z' })).body.error.code).toBe('VISIT_CLOSED');

    fakeDb.visit.findFirst.mockResolvedValue(ownRow());
    const future = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', auth).send({ at: '2026-12-24T04:00:00Z' });
    expect(future.body.error.fieldErrors).toEqual({ at: 'visit.checkInTime' });
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('check-in sent late from the offline queue: a visit already marked missed is accepted when "at" was in time', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ date: D('2026-12-24'), startTime: T('07:00'), endTime: T('09:00'), status: 'missed' }));
    const res = await request(app).post(api(`/visits/${VISIT}/check-in`)).set('Authorization', await as('caretaker')).send({ at: '2026-12-24T01:40:00Z' });
    expect(res.status).toBe(200);
    expect(call<{ where: unknown }>(fakeDb.visit.updateMany).where).toEqual({ id: VISIT, status: 'missed', checkInAt: null });
  });

  it('check-out without check-in → CONFLICT; after check-in → completed, family told; again → the first check-out', async () => {
    const auth = await as('caretaker');
    fakeDb.visit.findFirst.mockResolvedValue(ownRow());
    const before = await request(app).post(api(`/visits/${VISIT}/check-out`)).set('Authorization', auth).send({ at: '2026-12-24T03:01:00Z' });
    expect(before.body.error).toMatchObject({ code: 'CONFLICT', details: { status: 'scheduled' } });

    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ status: 'in_progress', checkInAt: new Date('2026-12-24T02:00:00Z') }));
    fakeDb.familyLink.findMany.mockResolvedValue([{ familyUserId: FAMILY }]);
    const out = await request(app).post(api(`/visits/${VISIT}/check-out`)).set('Authorization', auth).send({ at: '2026-12-24T02:55:00Z' });
    expect(out.status).toBe(200);
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: VISIT, status: 'in_progress' }, data: expect.objectContaining({ status: 'completed', checkOutAt: new Date('2026-12-24T02:55:00Z') }) }));
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: FAMILY, type: 'visit_completed', title: 'Today’s visit with Lakshmi Devi is complete', body: 'Asha Nair checked out at 8:25 AM.' })]);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ changes: { status: { from: 'in_progress', to: 'completed' } } });

    resetFakeDb();
    vi.clearAllMocks();
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ status: 'completed', checkInAt: new Date('2026-12-24T02:00:00Z'), checkOutAt: new Date('2026-12-24T02:55:00Z') }));
    const again = await request(app).post(api(`/visits/${VISIT}/check-out`)).set('Authorization', auth).send({ at: '2026-12-24T03:00:00Z' });
    expect(again.body.data).toMatchObject({ at: '2026-12-24T02:55:00.000Z' });
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('check-out before the check-in time is refused', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(ownRow({ status: 'in_progress', checkInAt: new Date('2026-12-24T02:00:00Z') }));
    const res = await request(app).post(api(`/visits/${VISIT}/check-out`)).set('Authorization', await as('caretaker')).send({ at: '2026-12-24T01:00:00Z' });
    expect(res.body.error.fieldErrors).toEqual({ at: 'visit.checkInTime' });
  });
});

/* ───────────── Jobs ───────────── */
describe('visit sweep', () => {
  const sweepRow = { id: VISIT, patientId: PATIENT, date: D('2026-12-24'), startTime: T('07:30'), endTime: T('08:30'), patient: { name: 'Lakshmi Devi', addressArea: 'Malleshwaram', addressCity: 'Bengaluru' }, caretaker: { id: STAFF, name: 'Asha Nair' } };

  it('a scheduled visit with no check-in at start + grace → missed; caretaker and admins (who want it) are told', async () => {
    fakeDb.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: VISIT }]);
    fakeDb.visit.findUnique.mockResolvedValue(sweepRow);
    fakeDb.user.findMany.mockResolvedValue([
      { id: ADMIN_A, notificationPreferences: {} },
      { id: ADMIN_B, notificationPreferences: { missedVisits: false } },
    ]);
    expect(await sweepVisits(NOW)).toEqual({ reminded: 0, missed: 1 });
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith({ where: { id: VISIT, status: 'scheduled', checkInAt: null }, data: { status: 'missed', version: { increment: 1 } } });
    expect(notifications().map((n) => n.recipientId)).toEqual([STAFF, ADMIN_A]);
    expect(notifications()[0]).toMatchObject({ type: 'visit_missed', title: 'Missed visit: Lakshmi Devi at 7:30 AM — please update' });
    expect(outboxEvents()).toContainEqual(['visit:status-changed', { to: [`user:${STAFF}`, `patient:${PATIENT}:family`, 'role:admin'], data: { visitId: VISIT, patientId: PATIENT, status: 'missed' } }]);
    // The SQL uses the grace from settings and only scheduled visits without a check-in.
    const sql = (fakeDb.$queryRaw.mock.calls[1]![0] as unknown as TemplateStringsArray).join('?');
    expect(sql).toMatch(/status = 'scheduled' AND check_in_at IS NULL/);
    expect(sql).toMatch(/make_interval\(mins => \?::int\)/);
    expect(fakeDb.$queryRaw.mock.calls[1]).toContain(30);
  });

  it('a visit checked in meanwhile is left alone (compare-and-set finds nothing → no notification)', async () => {
    fakeDb.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: VISIT }]);
    fakeDb.visit.updateMany.mockResolvedValue({ count: 0 });
    expect(await sweepVisits(NOW)).toEqual({ reminded: 0, missed: 0 });
    expect(notifications()).toEqual([]);
    expect(outboxEvents()).toEqual([]);
  });

  it('reminder 1 hour before, once (reminder_sent_at)', async () => {
    fakeDb.$queryRaw.mockResolvedValueOnce([{ id: VISIT }]).mockResolvedValueOnce([]);
    fakeDb.visit.findUnique.mockResolvedValue({ ...sweepRow, startTime: T('09:30'), endTime: T('10:30') });
    expect(await sweepVisits(NOW)).toEqual({ reminded: 1, missed: 0 });
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith({ where: { id: VISIT, status: 'scheduled', reminderSentAt: null }, data: { reminderSentAt: NOW } });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'visit_reminder', title: 'Reminder: Visit with Lakshmi Devi in 1 hour', body: '9:30 AM · Malleshwaram' })]);
  });
});
