import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));
vi.mock('../src/modules/settings/settings.service', () => ({
  settingsService: {
    appConfig: vi.fn(async () => ({ minVersion: '1.0.0', latestVersion: '1.0.0', checkIn: { radiusMeters: 150, gpsEnabled: true }, contacts: { adminDesk: '', helpline: '+918012345678', emergency: '108' } })),
    system: vi.fn(),
    invalidate: vi.fn(),
  },
}));

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { toVisit } = await import('../src/modules/visits/visit.serializer');

const { app } = createApp();
const ME = '99999999-9999-4999-8999-999999999999';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const CARETAKER = '22222222-2222-4222-8222-222222222222';
const DOCTOR = '33333333-3333-4333-8333-333333333333';
const FAMILY = '44444444-4444-4444-8444-444444444444';

async function as(role: UserRole, userId = ME) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '55555555-5555-4555-8555-555555555555' })}`;
}
const api = (path: string) => `/api/v1${path}`;
const whereOf = (fn: { mock: { calls: unknown[][] } }, i = 0) => (fn.mock.calls[i]![0] as { where: unknown }).where;

const listRow = (over: Record<string, unknown> = {}) => ({
  id: PATIENT,
  patientCode: 'P-1001',
  name: 'Lakshmi Devi',
  dateOfBirth: new Date('1948-03-14T00:00:00Z'),
  gender: 'female',
  contactNumber: '+919876500001',
  addressStreet: '12, 4th Cross, Malleshwaram',
  addressCity: 'Bengaluru',
  addressState: 'Karnataka',
  addressPincode: '560003',
  emergencyContactName: 'Suresh Kumar',
  emergencyContactMobile: '+919876500002',
  status: 'active',
  createdAt: new Date('2026-12-01T05:00:00Z'),
  assignments: [
    { role: 'doctor', assignedAt: new Date('2026-12-02T05:00:00Z'), staff: { id: DOCTOR, name: 'Dr Kavya Rao', role: 'doctor', mobile: '+919876500021', onLeaveUntil: null } },
    { role: 'caretaker', assignedAt: new Date('2026-12-03T05:00:00Z'), staff: { id: CARETAKER, name: 'Asha Nair', role: 'caretaker', mobile: '+919876500031', onLeaveUntil: null } },
  ],
  carePlans: [{ id: 'cp-1', name: 'Daily care plan' }],
  familyLinks: [{ id: 'l-1' }],
  alerts: [],
  ...over,
});
const detailRow = (over: Record<string, unknown> = {}) => ({
  ...listRow(),
  medicalConditions: 'Type 2 diabetes',
  allergies: null,
  bloodGroup: 'O_POS',
  version: 3,
  familyLinks: [{ status: 'active', relationship: 'daughter', familyUser: { id: FAMILY, name: 'Priya Sharma', mobile: '+919876543210', accountStatus: 'active' } }],
  ...over,
});
const upsert = (over: Record<string, unknown> = {}) => ({
  name: 'Lakshmi Devi',
  dateOfBirth: '1948-03-14',
  gender: 'female',
  contactNumber: '98765 00001',
  address: { street: '12, 4th Cross, Malleshwaram', city: 'Bengaluru', state: 'Karnataka', pinCode: '560003' },
  emergencyContact: { name: 'Suresh Kumar', number: '9876500002' },
  medicalConditions: 'Type 2 diabetes',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
});

/* ───────────── Scope and access ───────────── */
describe('who can read a patient', () => {
  it('staff: a patient they are not assigned to → 404 (never 403), checked in the query', async () => {
    const res = await request(app).get(api(`/patients/${PATIENT}`)).set('Authorization', await as('caretaker'));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(whereOf(fakeDb.patient.findFirst)).toEqual({ id: PATIENT, assignments: { some: { staffId: ME, unassignedAt: null } } });
  });

  it('staff: their assigned patient → StaffPatientProfile', async () => {
    fakeDb.patient.findFirst.mockResolvedValue({
      ...listRow(),
      addressArea: 'Malleshwaram',
      addressLandmark: null,
      latitude: { toNumber: () => 13.0035 },
      longitude: { toNumber: () => 77.5709 },
      medicalConditions: 'Type 2 diabetes',
      allergies: 'Penicillin',
      bloodGroup: 'B_NEG',
      emergencyContactRelation: 'son',
      carePlans: [{ id: 'cp-1', name: 'Daily care plan', startDate: new Date('2026-12-01T00:00:00Z'), endDate: null, doctorInstructions: null, tasks: [{ id: 't-1', title: 'Check BP', category: 'vitals', frequency: 'every_visit', instructions: null, required: true }] }],
    });
    fakeDb.visit.findMany.mockResolvedValue([
      { id: 'v-1', date: new Date('2026-12-23T00:00:00Z'), startTime: new Date('1970-01-01T09:30:00Z'), status: 'completed', checkInAt: null, caretaker: { id: CARETAKER, name: 'Asha Nair', role: 'caretaker' }, careUpdates: [{ notes: 'Ate well, BP normal.' }] },
    ]);
    const res = await request(app).get(api(`/patients/${PATIENT}`)).set('Authorization', await as('nurse'));
    expect(res.status).toBe(200);
    expect(res.body.data.patient).toMatchObject({ _id: PATIENT, area: 'Malleshwaram', alerts: 'Allergies: Penicillin', bloodGroup: 'B-', location: { lat: 13.0035, lng: 77.5709 }, emergencyContact: { phone: '+919876500002', relationship: 'son' } });
    expect(res.body.data.carePlan.tasks).toEqual([{ _id: 't-1', title: 'Check BP', category: 'vitals', frequency: 'every_visit', required: true }]);
    expect(res.body.data.careTeam).toHaveLength(2);
    // 09:30 IST on 23 Dec = 04:00 UTC.
    expect(res.body.data.recentVisits[0]).toEqual({ _id: 'v-1', at: '2026-12-23T04:00:00.000Z', by: { _id: CARETAKER, name: 'Asha Nair', role: 'caretaker' }, status: 'completed', summary: 'Ate well, BP normal.' });
  });

  it('admin: any patient → PatientDetail with version, care team and family', async () => {
    fakeDb.patient.findUnique.mockResolvedValue(detailRow());
    fakeDb.visit.count.mockResolvedValue(12);
    const res = await request(app).get(api(`/patients/${PATIENT}`)).set('Authorization', await as('admin'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      _id: PATIENT,
      patientCode: 'P-1001',
      dateOfBirth: '1948-03-14T00:00:00.000Z',
      assignedCaretaker: { _id: CARETAKER, name: 'Asha Nair', role: 'caretaker' },
      activeCarePlan: { _id: 'cp-1', name: 'Daily care plan' },
      familyLinked: true,
      bloodGroup: 'O+',
      version: 3,
      visitCount: 12,
      family: [{ _id: FAMILY, name: 'Priya Sharma', relationship: 'daughter', mobile: '+919876543210', status: 'active' }],
    });
    expect(res.body.data.careTeam.map((m: { role: string }) => m.role)).toEqual(['doctor', 'caretaker']);
    expect(res.body.data).not.toHaveProperty('id');
  });

  it('family accounts cannot open patient profiles (403 from the registry)', async () => {
    expect((await request(app).get(api(`/patients/${PATIENT}`)).set('Authorization', await as('family'))).status).toBe(403);
    expect((await request(app).get(api('/patients')).set('Authorization', await as('caretaker'))).status).toBe(403);
  });

  it('an id that is not a UUID is simply not found', async () => {
    const res = await request(app).get(api('/patients/P-1001')).set('Authorization', await as('admin'));
    expect(res.status).toBe(404);
    expect(fakeDb.patient.findUnique).not.toHaveBeenCalled();
  });

  it('fixed paths are not taken for an id (/patients/check-mobile, /lookup, /assigned)', async () => {
    const res = await request(app).get(api('/patients/check-mobile')).query({ number: '9876500001' }).set('Authorization', await as('admin'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ available: true });
    expect(whereOf(fakeDb.patient.count)).toEqual({ contactNumber: '+919876500001' });
  });

  it('GET /patients/assigned lists only current assignments of the caller', async () => {
    fakeDb.patient.findMany.mockResolvedValue([]);
    const res = await request(app).get(api('/patients/assigned')).query({ q: 'laks' }).set('Authorization', await as('doctor'));
    expect(res.status).toBe(200);
    expect(whereOf(fakeDb.patient.findMany)).toMatchObject({ assignments: { some: { staffId: ME, unassignedAt: null } } });
  });

  it('family care team: only their linked patient (404 otherwise), deactivated staff left out', async () => {
    const res404 = await request(app).get(api(`/patients/${PATIENT}/care-team`)).set('Authorization', await as('family'));
    expect(res404.status).toBe(404);
    expect(whereOf(fakeDb.patient.findFirst)).toEqual({ id: PATIENT, familyLinks: { some: { familyUserId: ME, status: 'active' } } });

    const staff = (id: string, role: string, accountStatus = 'active') => ({ id, name: `${role} ${id.slice(0, 2)}`, role, specialisation: role === 'doctor' ? 'Geriatrics' : null, registrationNumber: role === 'doctor' ? 'KMC55555' : null, onLeaveUntil: null, accountStatus, photoUpload: null });
    fakeDb.patient.findFirst.mockResolvedValue({
      id: PATIENT,
      assignments: [
        { assignedAt: new Date('2026-12-02T05:00:00Z'), staff: staff(DOCTOR, 'doctor') },
        { assignedAt: new Date('2026-12-03T05:00:00Z'), staff: staff(CARETAKER, 'caretaker') },
        { assignedAt: new Date('2026-12-03T05:00:00Z'), staff: staff('66666666-6666-4666-8666-666666666666', 'nurse', 'deactivated') },
      ],
    });
    const res = await request(app).get(api(`/patients/${PATIENT}/care-team`)).set('Authorization', await as('family'));
    expect(res.status).toBe(200);
    expect(res.body.data.doctors).toEqual([{ _id: DOCTOR, name: expect.any(String), specialization: 'Geriatrics', registrationNumber: 'KMC55555', photoUrl: null, canMessage: true }]);
    expect(res.body.data.caretakers).toEqual([{ _id: CARETAKER, name: expect.any(String), designation: 'caretaker', photoUrl: null, status: 'active', assignedSince: '2026-12-03T05:00:00.000Z', canMessage: true }]);
    expect(res.body.data.primaryContact).toMatchObject({ phone: '+918012345678' });
  });
});

/* ───────────── List ───────────── */
describe('GET /patients', () => {
  it('returns the page and filters in the query', async () => {
    fakeDb.patient.findMany.mockResolvedValue([listRow()]);
    fakeDb.patient.count.mockResolvedValue(41);
    const res = await request(app)
      .get(api('/patients'))
      .query({ page: 2, limit: 20, search: 'P-10', status: 'active', hasFamily: 'not_linked', hasCarePlan: 'all', sort: 'age:desc' })
      .set('Authorization', await as('admin'));
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 2, limit: 20, total: 41, totalPages: 3 });
    expect(res.body.data[0]).toMatchObject({ _id: PATIENT, assignedCaretaker: { _id: CARETAKER }, emergencyContact: { name: 'Suresh Kumar', number: '+919876500002' } });
    const args = fakeDb.patient.findMany.mock.calls[0]![0] as unknown as { where: { AND: unknown[] }; orderBy: unknown; skip: number };
    expect(args.skip).toBe(20);
    expect(args.where.AND).toEqual([
      { OR: [{ name: { contains: 'P-10', mode: 'insensitive' } }, { patientCode: { contains: 'P-10', mode: 'insensitive' } }] },
      { status: 'active' },
      { familyLinks: { none: { status: 'active' } } },
    ]);
    // Oldest first = earliest date of birth.
    expect(args.orderBy).toEqual([{ dateOfBirth: 'asc' }, { name: 'asc' }]);
  });
});

/* ───────────── Create and update ───────────── */
describe('POST /patients', () => {
  it('creates the patient (code from the database sequence) and audits it', async () => {
    fakeDb.patient.create.mockResolvedValue({ id: PATIENT });
    fakeDb.patient.findUnique.mockResolvedValue(detailRow({ version: 1, familyLinks: [] }));
    const res = await request(app).post(api('/patients')).set('Authorization', await as('admin')).send(upsert());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: PATIENT, patientCode: 'P-1001', version: 1 });
    const data = (fakeDb.patient.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data;
    expect(data).toEqual({
      name: 'Lakshmi Devi',
      dateOfBirth: new Date('1948-03-14T00:00:00Z'),
      gender: 'female',
      contactNumber: '+919876500001',
      addressStreet: '12, 4th Cross, Malleshwaram',
      addressCity: 'Bengaluru',
      addressState: 'Karnataka',
      addressPincode: '560003',
      emergencyContactName: 'Suresh Kumar',
      emergencyContactMobile: '+919876500002',
      medicalConditions: 'Type 2 diabetes',
      allergies: null,
      createdById: ME,
    });
    expect(data).not.toHaveProperty('patientCode');
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resource: 'patient', resourceId: PATIENT, performedById: ME });
  });

  it('field errors are validation keys', async () => {
    const res = await request(app)
      .post(api('/patients'))
      .set('Authorization', await as('admin'))
      .send(upsert({ name: 'L', dateOfBirth: '14 March 1948', address: { street: 'short', city: 'Bengaluru', state: 'Karnataka', pinCode: '056000' }, emergencyContact: { name: 'Suresh', number: '98765 00001' } }));
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toMatchObject({ name: 'patient.name', dateOfBirth: 'patient.dobRequired', 'address.street': 'patient.address', 'address.pinCode': 'patient.pinCode' });
  });

  it('DUPLICATE_PATIENT for the same name and date of birth; a used contact number → mobile.taken', async () => {
    fakeDb.patient.findFirst.mockResolvedValueOnce({ id: PATIENT, name: 'Lakshmi Devi', dateOfBirth: new Date('1948-03-14T00:00:00Z') });
    const dup = await request(app).post(api('/patients')).set('Authorization', await as('admin')).send(upsert());
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE_PATIENT', details: { match: { _id: PATIENT } } });

    fakeDb.patient.count.mockResolvedValueOnce(1);
    const taken = await request(app).post(api('/patients')).set('Authorization', await as('admin')).send(upsert());
    expect(taken.status).toBe(400);
    expect(taken.body.error.fieldErrors).toEqual({ contactNumber: 'mobile.taken' });
    expect(fakeDb.patient.create).not.toHaveBeenCalled();
  });
});

describe('PUT /patients/:id (optimistic locking)', () => {
  const current = { version: 3, name: 'Lakshmi Devi', dateOfBirth: new Date('1948-03-14T00:00:00Z'), gender: 'female', contactNumber: '+919876500001', addressStreet: '12, 4th Cross, Malleshwaram', addressCity: 'Bengaluru', addressState: 'Karnataka', addressPincode: '560003', emergencyContactName: 'Suresh Kumar', emergencyContactMobile: '+919876500002', medicalConditions: 'Type 2 diabetes', allergies: null };

  it('requires the version being edited', async () => {
    const res = await request(app).put(api(`/patients/${PATIENT}`)).set('Authorization', await as('admin')).send(upsert());
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ version: 'required' });
  });

  it('a stale version → 409 VERSION_CONFLICT with the current version', async () => {
    fakeDb.patient.findUnique.mockResolvedValue(current);
    const res = await request(app).put(api(`/patients/${PATIENT}`)).set('Authorization', await as('admin')).send(upsert({ version: 2 }));
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'VERSION_CONFLICT', details: { currentVersion: 3 } });
    expect(fakeDb.patient.updateMany).not.toHaveBeenCalled();
  });

  it('saved in between (compare-and-set finds nothing) → VERSION_CONFLICT', async () => {
    fakeDb.patient.findUnique.mockResolvedValue(current);
    fakeDb.patient.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app).put(api(`/patients/${PATIENT}`)).set('Authorization', await as('admin')).send(upsert({ version: 3 }));
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('updates where the version still matches, bumps it and audits only what changed', async () => {
    fakeDb.patient.findUnique.mockResolvedValueOnce(current).mockResolvedValueOnce(detailRow({ version: 4, allergies: 'Penicillin' }));
    const res = await request(app).put(api(`/patients/${PATIENT}`)).set('Authorization', await as('admin')).send(upsert({ version: 3, allergies: 'Penicillin' }));
    expect(res.status).toBe(200);
    expect(res.body.data.version).toBe(4);
    const call = fakeDb.patient.updateMany.mock.calls[0]![0] as unknown as { where: unknown; data: Record<string, unknown> };
    expect(call.where).toEqual({ id: PATIENT, version: 3 });
    expect(call.data).toMatchObject({ allergies: 'Penicillin', version: { increment: 1 } });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'update', resource: 'patient', changes: { allergies: { from: null, to: 'Penicillin' } } });
    expect(Object.keys((writeAudit.mock.calls[0]![1] as { changes: object }).changes)).toEqual(['allergies']);
  });
});

/* ───────────── Visits, vitals, lookup ───────────── */
describe('visits and vitals', () => {
  it('Visit start/end come from the IST date and times', () => {
    const v = toVisit(
      { id: 'v', date: new Date('2026-12-24T00:00:00Z'), startTime: new Date('1970-01-01T09:30:00Z'), endTime: new Date('1970-01-01T10:15:00Z'), status: 'scheduled', checkInAt: null, checkOutAt: null, internalNotes: null, patient: { id: PATIENT, name: 'L' }, caretaker: { id: CARETAKER, name: 'A', role: 'caretaker' } },
      { now: Date.parse('2026-12-24T03:00:00Z'), graceMs: 30 * 60_000 },
    );
    expect(v).toMatchObject({ start: '2026-12-24T04:00:00.000Z', end: '2026-12-24T04:45:00.000Z', delayed: false });
    expect(v).not.toHaveProperty('notes');
  });

  it('vitals come from approved care updates of the period', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    fakeDb.careUpdate.findMany.mockResolvedValue([{ visitDate: new Date('2026-12-23T00:00:00Z'), temperatureF: { toNumber: () => 98.4 }, pulse: 72, bpSystolic: 128, bpDiastolic: 80, spo2: 97, bloodSugar: null, weightKg: null }]);
    const res = await request(app).get(api(`/patients/${PATIENT}/vitals`)).query({ days: 7 }).set('Authorization', await as('admin'));
    expect(res.body.data).toEqual([{ date: '2026-12-23T00:00:00.000Z', temperatureF: 98.4, pulse: 72, systolic: 128, diastolic: 80, spo2: 97, bloodSugar: null, weightKg: null }]);
    expect(whereOf(fakeDb.careUpdate.findMany)).toMatchObject({ patientId: PATIENT, status: 'approved' });
  });

  it('lookup: active patients with family name and carers (no doctors)', async () => {
    fakeDb.patient.findMany.mockResolvedValue([
      { id: PATIENT, name: 'Lakshmi Devi', patientCode: 'P-1001', assignments: [{ staff: { id: DOCTOR, name: 'Dr K', role: 'doctor' } }, { staff: { id: CARETAKER, name: 'Asha', role: 'caretaker' } }], familyLinks: [{ familyUser: { name: 'Priya Sharma' } }], carePlans: [] },
    ]);
    const res = await request(app).get(api('/patients/lookup')).query({ search: 'laks' }).set('Authorization', await as('admin'));
    expect(res.body.data).toEqual([{ _id: PATIENT, name: 'Lakshmi Devi', patientCode: 'P-1001', family: 'Priya Sharma', caretakers: [{ _id: CARETAKER, name: 'Asha', role: 'caretaker' }], hasActivePlan: false }]);
  });
});
