import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import {
  ADMIN,
  CU,
  D,
  DOCTOR,
  FAMILY,
  OTHER_FAMILY,
  OTHER_PATIENT,
  PATIENT,
  REJECT_REASON,
  RecordingStorage,
  STAFF,
  TASK_A,
  TASK_B,
  UPLOAD_1,
  UPLOAD_2,
  VISIT,
  api,
  approved,
  careUpdateRow,
  fileRef,
  lockedRow,
  matches,
  rejected,
  serveCareUpdates,
  serveTable,
  servePlan,
  submitBody,
  submitVisitRow,
  type CareUpdateFixture,
  type GatedRow,
  type Links,
} from './helpers/care-update-fixtures';
import { RX, RX_REJECT_REASON, recordRow, rxApproved, rxRejected, rxRow } from './helpers/clinical-fixtures';

/**
 * THE APPROVAL GATE. Families only ever see approved care updates of their linked patient, on every path:
 * list, detail, socket events, notifications and photo URLs; and never a reason, reviewer or history.
 * The fake DB answers care-update queries from an in-memory table using the real `where` the code sends,
 * so a missing filter shows up as a leak here.
 */
const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, outboxEvents, notifications } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { setStorage } = await import('../src/infra/storage/storage');

const { app } = createApp();
const storage = new RecordingStorage();
setStorage(storage);

async function as(role: UserRole, userId: string) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}

// Lakshmi (PATIENT) is followed by FAMILY; OTHER_PATIENT by OTHER_FAMILY.
const links: Links = [
  { familyUserId: FAMILY, patientId: PATIENT, status: 'active' },
  { familyUserId: OTHER_FAMILY, patientId: OTHER_PATIENT, status: 'active' },
];
const PENDING_ID = 'cccccccc-cccc-4ccc-8ccc-00000000000a';
const REJECTED_ID = 'cccccccc-cccc-4ccc-8ccc-00000000000b';
const APPROVED_ID = 'cccccccc-cccc-4ccc-8ccc-00000000000c';
const OTHERS_ID = 'cccccccc-cccc-4ccc-8ccc-00000000000d';
const PENDING_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-00000000000a';
const REJECTED_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-00000000000b';
const APPROVED_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-00000000000c';
const OTHERS_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-00000000000d';

const table: CareUpdateFixture[] = [
  careUpdateRow({ id: PENDING_ID, photos: [{ caption: null, upload: fileRef(PENDING_PHOTO) }], concerns: [{ severity: 'medium', description: 'Swollen ankle, pending review' }] }),
  rejected({ id: REJECTED_ID, photos: [{ caption: null, upload: fileRef(REJECTED_PHOTO) }] }),
  approved({ id: APPROVED_ID, photos: [{ caption: 'Lunch', upload: fileRef(APPROVED_PHOTO) }] }),
  approved({ id: OTHERS_ID, patientId: OTHER_PATIENT, patient: { id: OTHER_PATIENT, name: 'Ramesh Gowda' }, photos: [{ caption: null, upload: fileRef(OTHERS_PHOTO) }] }),
];

let family: string;
let otherFamily: string;
let admin: string;
let staff: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  family = await as('family', FAMILY);
  otherFamily = await as('family', OTHER_FAMILY);
  admin = await as('admin', ADMIN);
  staff = await as('caretaker', STAFF);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  storage.signed.length = 0;
  serveCareUpdates(fakeDb.careUpdate, table, links);
  // visitsRepository.linkedPatient(patientId, familyUserId)
  fakeDb.patient.findFirst.mockImplementation(async (args: { where: { id: string; familyLinks: { some: { familyUserId: string } } } }) =>
    links.some((l) => l.patientId === args.where.id && l.familyUserId === args.where.familyLinks.some.familyUserId && l.status === 'active') ? { id: args.where.id } : null,
  );
});

/** Words that must never appear in a family response. */
const FORBIDDEN = [REJECT_REASON, 'rejectionReason', 'rejectionCategory', '"review"', 'reviewer', 'unreviewed', 'withinRadius', 'taskIds', 'nutrition', 'mobility', 'history', 'Kavya Admin'];
function expectClean(body: unknown) {
  const text = JSON.stringify(body);
  for (const word of FORBIDDEN) expect(text, `family response contains ${word}`).not.toContain(word);
}

describe('family: GET /care-updates', () => {
  it('returns only approved updates of the linked patient', async () => {
    const res = await request(app).get(api(`/care-updates?patientId=${PATIENT}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([APPROVED_ID]);
    expect(res.body.pagination.total).toBe(1);
    expectClean(res.body);
  });

  it.each(['pending_approval', 'rejected', 'all'])('forces status=approved whatever is sent (%s)', async (status) => {
    const res = await request(app).get(api(`/care-updates?patientId=${PATIENT}&status=${status}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([APPROVED_ID]);
    expectClean(res.body);
  });

  it('without patientId: still only their own patient, never another family’s', async () => {
    const res = await request(app).get(api('/care-updates?status=all')).set('Authorization', family);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([APPROVED_ID]);
  });

  it('another family’s patient → 404', async () => {
    const res = await request(app).get(api(`/care-updates?patientId=${OTHER_PATIENT}`)).set('Authorization', family);
    expect(res.status).toBe(404);
  });

  it('signs only the approved update’s photos', async () => {
    await request(app).get(api(`/care-updates?patientId=${PATIENT}&status=all`)).set('Authorization', family);
    expect(storage.signed).toEqual([APPROVED_PHOTO]);
  });

  it('the other family sees only their own patient’s approved update', async () => {
    const res = await request(app).get(api('/care-updates')).set('Authorization', otherFamily);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([OTHERS_ID]);
    expect(storage.signed).toEqual([OTHERS_PHOTO]);
  });

  it('a removed family link sees nothing', async () => {
    serveCareUpdates(fakeDb.careUpdate, table, [{ familyUserId: FAMILY, patientId: PATIENT, status: 'removed' }]);
    const res = await request(app).get(api('/care-updates')).set('Authorization', family);
    expect(res.body.data).toEqual([]);
  });
});

describe('family: GET /care-updates/:id', () => {
  it.each([
    ['pending', PENDING_ID],
    ['rejected', REJECTED_ID],
    ['another family’s approved', OTHERS_ID],
  ])('%s → 404, no photo signed', async (_label, id) => {
    const res = await request(app).get(api(`/care-updates/${id}`)).set('Authorization', family);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(REJECT_REASON);
    expect(storage.signed).toEqual([]);
  });

  it('approved and linked → the update with a signed photo, nothing internal', async () => {
    const res = await request(app).get(api(`/care-updates/${APPROVED_ID}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('approved');
    expect(res.body.data.photos).toEqual([{ _id: APPROVED_PHOTO, url: expect.stringContaining(`signed-${APPROVED_PHOTO}`), caption: 'Lunch' }]);
    expect(res.body.data.review).toBeUndefined();
    expectClean(res.body);
  });

  it('family cannot reach the admin-only commands and history', async () => {
    for (const [method, path] of [
      ['get', `/care-updates/${APPROVED_ID}/history`],
      ['get', '/care-updates/counts'],
      ['post', `/care-updates/${PENDING_ID}/approve`],
      ['post', `/care-updates/${PENDING_ID}/reject`],
      ['get', '/care-updates/mine'],
    ] as const) {
      const res = await request(app)[method](api(path)).set('Authorization', family).set('Idempotency-Key', `gate-${method}-${path.length}`).send({});
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });
});

/** Events that reached a family room, and notifications to a family member. */
const FAMILY_ROOM = `patient:${PATIENT}:family`;
const familyEvents = () => outboxEvents().filter(([, p]) => p.to.some((room) => room.endsWith(':family') || room === `user:${FAMILY}`));
const familyNotifications = () => notifications().filter((n) => n.recipientId === FAMILY);

function mockSubmitPath() {
  fakeDb.visit.findFirst.mockResolvedValue(submitVisitRow());
  fakeDb.careUpdate.findFirst.mockReset();
  fakeDb.careUpdate.findFirst.mockResolvedValueOnce(null).mockResolvedValue(careUpdateRow({ concerns: [{ severity: 'medium', description: 'Swollen left ankle since morning' }] }));
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string } }) => ({ ...fileRef(args.where.id), context: 'care_update_photo' }));
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.careUpdate.create.mockResolvedValue({ id: CU });
  servePlan(fakeDb);
  fakeDb.alert.create.mockResolvedValue({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1' });
  fakeDb.familyLink.findMany.mockResolvedValue([{ familyUserId: FAMILY }]);
  fakeDb.user.findMany.mockImplementation(async (args: { where: { role: unknown } }) =>
    args.where.role === 'family' ? [{ id: FAMILY, notificationPreferences: {} }] : [{ id: ADMIN, notificationPreferences: {} }],
  );
  fakeDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (strings.join('?').includes('nextval') ? [{ n: 7n }] : []));
}

describe('realtime and notifications', () => {
  it('submit (with a concern): care-update:submitted and alert:new never reach the family; no care-update notification for them', async () => {
    mockSubmitPath();
    const res = await request(app)
      .post(api('/care-updates'))
      .set('Authorization', staff)
      .set('Idempotency-Key', 'gate-submit-0001')
      .send(submitBody({ concern: { severity: 'medium', description: 'Swollen left ankle since morning' }, photoIds: [UPLOAD_1, UPLOAD_2] }));
    expect(res.status).toBe(201);

    const events = outboxEvents();
    expect(events.find(([n]) => n === 'care-update:submitted')?.[1].to).toEqual(['role:admin']);
    expect(events.find(([n]) => n === 'alert:new')?.[1].to).toEqual(['role:admin', `patient:${PATIENT}:staff`]);
    // Only the visit itself (status, "visit complete") may reach the family: no care-update or alert content.
    for (const [name] of familyEvents()) expect(['visit:status-changed', 'notification:new']).toContain(name);
    for (const n of familyNotifications()) {
      expect(n.type).toBe('visit_completed');
      expect(JSON.stringify(n)).not.toMatch(/ankle|concern|care update/i);
    }
  });

  it('reject: care-update:rejected to admins and the caretaker only; the family is never told, the reason never leaves', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(rejected({ id: CU }));
    const res = await request(app)
      .post(api(`/care-updates/${CU}/reject`))
      .set('Authorization', admin)
      .set('Idempotency-Key', 'gate-reject-0001')
      .send({ reason: REJECT_REASON, category: 'incorrect_information' });
    expect(res.status).toBe(200);
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:rejected')!;
    expect(payload.to).toEqual(['role:admin', `user:${STAFF}`]);
    expect(familyEvents()).toEqual([]);
    expect(familyNotifications()).toEqual([]);
    expect(notifications().filter((n) => n.recipientId !== STAFF)).toEqual([]);
  });

  it('approve: care-update:approved reaches the family room, with no reason; the family notification is the spec text', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(approved({ id: CU }));
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, notificationPreferences: {} }]);
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', 'gate-approve-001');
    expect(res.status).toBe(200);
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:approved')!;
    expect(payload.to).toEqual(['role:admin', `user:${STAFF}`, FAMILY_ROOM]);
    expect(payload.data).toEqual({ careUpdateId: CU, kind: 'visit', patientId: PATIENT, patientName: 'Lakshmi Devi' });
    const [n] = familyNotifications();
    expect(n).toMatchObject({ type: 'care_update_approved', title: 'New care update available for Lakshmi Devi', link: `/care-timeline?update=${CU}` });
    expect(JSON.stringify(n)).not.toContain(REJECT_REASON);
  });

  it('approve: a family member with careUpdates off gets no notification (the timeline still updates live)', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(approved({ id: CU }));
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, notificationPreferences: { careUpdates: false } }]);
    await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', 'gate-approve-002');
    expect(familyNotifications()).toEqual([]);
    expect(outboxEvents().find(([n]) => n === 'care-update:approved')?.[1].to).toContain(FAMILY_ROOM);
  });

  it('approve only notifies members of this patient (the family query is scoped by an active link)', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(approved({ id: CU }));
    await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', 'gate-approve-003');
    const familyQuery = fakeDb.user.findMany.mock.calls.map((c) => (c[0] as unknown as { where: Record<string, unknown> }).where).find((w) => w.role === 'family');
    expect(familyQuery).toEqual({ role: 'family', accountStatus: 'active', familyLinks: { some: { patientId: PATIENT, status: 'active' } } });
  });
});

describe('the family serializer itself refuses unapproved rows', () => {
  it('toFamilyCareUpdate throws NOT_FOUND for pending and rejected', async () => {
    const { toFamilyCareUpdate } = await import('../src/modules/care-updates/care-updates.serializer');
    await expect(toFamilyCareUpdate(careUpdateRow() as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(toFamilyCareUpdate(rejected() as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(storage.signed).toEqual([]);
  });

  it('a list row that slipped past the query is dropped, not served', async () => {
    // Simulate a broken query: findMany ignores the where and returns everything.
    fakeDb.careUpdate.findMany.mockResolvedValue(table.filter((r) => r.patientId === PATIENT));
    fakeDb.careUpdate.count.mockResolvedValue(3);
    const res = await request(app).get(api(`/care-updates?patientId=${PATIENT}`)).set('Authorization', family);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([APPROVED_ID]);
    expectClean(res.body);
    expect(storage.signed).toEqual([APPROVED_PHOTO]);
  });
});

describe('visit linkage for family reads stays approved-only', () => {
  it('the family visit query only ever exposes an approved careUpdateId', async () => {
    const { familyVisitSelect } = await import('../src/modules/visits/visits.repository');
    expect(familyVisitSelect.careUpdates.where).toEqual({ status: 'approved', kind: 'visit' });
    expect(VISIT).toBeTruthy();
  });
});

/* ═════════════ Prescriptions and medical records: the same gate ═════════════ */

const RX_PENDING = 'dddddddd-dddd-4ddd-8ddd-00000000000a';
const RX_REJECTED = 'dddddddd-dddd-4ddd-8ddd-00000000000b';
const RX_APPROVED = 'dddddddd-dddd-4ddd-8ddd-00000000000c';
const RX_OTHERS = 'dddddddd-dddd-4ddd-8ddd-00000000000d';
const APPROVED_DETAILS = 'Metformin 500 mg twice daily after food';
const fileOf = (id: string) => ({ id: `bbbbbbbb-bbbb-4bbb-8bbb-1${id.slice(-11)}`, storageKey: `prescription/${id}.pdf`, mimeType: 'application/pdf', fileName: `${id}.pdf`, sizeBytes: 1024 });
const rxTable = [
  rxRow({ id: RX_PENDING, upload: fileOf(RX_PENDING), medicationDetails: 'Pending details: insulin 10 units' }),
  rxRejected({ id: RX_REJECTED, upload: fileOf(RX_REJECTED), medicationDetails: 'Rejected details: unreadable dose' }),
  rxApproved({ id: RX_APPROVED, upload: fileOf(RX_APPROVED), medicationDetails: APPROVED_DETAILS }),
  rxApproved({ id: RX_OTHERS, patientId: OTHER_PATIENT, patient: { id: OTHER_PATIENT, name: 'Ramesh Gowda' }, upload: fileOf(RX_OTHERS), medicationDetails: 'Other family details' }),
];
const REC_LIVE = 'eeeeeeee-eeee-4eee-8eee-00000000000a';
const REC_ARCHIVED = 'eeeeeeee-eeee-4eee-8eee-00000000000b';
const REC_OTHERS = 'eeeeeeee-eeee-4eee-8eee-00000000000c';
const recTable = [
  recordRow({ id: REC_LIVE }),
  recordRow({ id: REC_ARCHIVED, status: 'archived', title: 'Withdrawn scan' }),
  recordRow({ id: REC_OTHERS, patientId: OTHER_PATIENT, patient: { name: 'Ramesh Gowda' } }),
];
const ids = (body: { data: Array<{ _id: string }> }) => body.data.map((r) => r._id);
// medicationDetails is family-visible on approved prescriptions; the details of pending, rejected or other patients' ones never are.
const RX_FORBIDDEN = [RX_REJECT_REASON, 'rejectionReason', '"review"', 'reviewer', 'Pending details', 'Rejected details', 'Other family details', 'publishedDirectly', 'Kavya Admin'];
function expectRxClean(body: unknown) {
  const text = JSON.stringify(body);
  for (const word of RX_FORBIDDEN) expect(text, `family response contains ${word}`).not.toContain(word);
}

describe('family: prescriptions', () => {
  beforeEach(() => serveTable(fakeDb.prescription, rxTable, links));

  it.each(['', '&status=pending', '&status=rejected', '&status=all'])('GET /prescriptions%s → only the approved one of their patient; no file link, nothing internal', async (extra) => {
    const res = await request(app).get(api(`/prescriptions?patientId=${PATIENT}${extra}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([RX_APPROVED]);
    expect(res.body.pagination.total).toBe(1);
    expect(res.body.data[0].fileUrl).toBe('');
    expect(res.body.data[0].medicationDetails).toBe(APPROVED_DETAILS);
    expectRxClean(res.body);
    expect(storage.signed).toEqual([]);
  });

  it('without patientId: still only their own patient; the other family only theirs', async () => {
    expect(ids((await request(app).get(api('/prescriptions')).set('Authorization', family)).body)).toEqual([RX_APPROVED]);
    expect(ids((await request(app).get(api('/prescriptions')).set('Authorization', otherFamily)).body)).toEqual([RX_OTHERS]);
  });

  it('another family’s patient → 404', async () => {
    expect((await request(app).get(api(`/prescriptions?patientId=${OTHER_PATIENT}`)).set('Authorization', family)).status).toBe(404);
  });

  it.each([
    ['pending', RX_PENDING],
    ['rejected', RX_REJECTED],
    ['another family’s approved', RX_OTHERS],
  ])('download of a %s prescription → 404, nothing signed, no audit', async (_label, id) => {
    const res = await request(app).get(api(`/prescriptions/${id}/download`)).set('Authorization', family);
    expect(res.status).toBe(404);
    expect(storage.signed).toEqual([]);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('download of their approved prescription → signed URL and an audit row (download, family)', async () => {
    const res = await request(app).get(api(`/prescriptions/${RX_APPROVED}/download`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.signedUrl).toContain(fileOf(RX_APPROVED).id);
    expect(writeAudit.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ action: 'download', resource: 'prescription', resourceId: RX_APPROVED, performedById: FAMILY, changes: expect.objectContaining({ role: 'family' }) })]);
  });

  it('a removed family link sees nothing and downloads nothing', async () => {
    serveTable(fakeDb.prescription, rxTable, [{ familyUserId: FAMILY, patientId: PATIENT, status: 'removed' }]);
    expect(ids((await request(app).get(api('/prescriptions')).set('Authorization', family)).body)).toEqual([]);
    expect((await request(app).get(api(`/prescriptions/${RX_APPROVED}/download`)).set('Authorization', family)).status).toBe(404);
  });

  it('family cannot approve, reject, upload or list mine (403)', async () => {
    expect((await request(app).post(api(`/prescriptions/${RX_PENDING}/approve`)).set('Authorization', family)).status).toBe(403);
    expect((await request(app).post(api(`/prescriptions/${RX_PENDING}/reject`)).set('Authorization', family).send({ reason: RX_REJECT_REASON })).status).toBe(403);
    expect((await request(app).get(api('/prescriptions/mine')).set('Authorization', family)).status).toBe(403);
  });

  it('the serializer refuses unapproved rows, and a row that slips past the query is dropped', async () => {
    const { toFamilyPrescription } = await import('../src/modules/prescriptions/prescriptions.serializer');
    await expect(toFamilyPrescription(rxRow() as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(toFamilyPrescription(rxRejected() as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    fakeDb.prescription.findMany.mockResolvedValue(rxTable.filter((r) => r.patientId === PATIENT));
    const res = await request(app).get(api(`/prescriptions?patientId=${PATIENT}`)).set('Authorization', family);
    expect(ids(res.body)).toEqual([RX_APPROVED]);
    expectRxClean(res.body);
  });
});

describe('prescriptions: realtime and notifications', () => {
  beforeEach(() => {
    fakeDb.user.findMany.mockImplementation(async (args: { where: { role: unknown } }) =>
      args.where.role === 'family' ? [{ id: FAMILY, notificationPreferences: {} }] : [{ id: ADMIN, name: 'Kavya Admin', role: 'admin', notificationPreferences: {} }],
    );
  });

  it('a pending upload: prescription:submitted to admins only; nothing for the family', async () => {
    fakeDb.patient.findFirst.mockResolvedValue({ id: PATIENT });
    fakeDb.user.findUnique.mockResolvedValue({ id: DOCTOR, trustedPrescriber: false });
    fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string } }) => ({ ...fileOf(RX_PENDING), id: args.where.id, context: 'prescription' }));
    fakeDb.upload.updateMany.mockResolvedValue({ count: 1 });
    fakeDb.prescription.create.mockResolvedValue(rxRow());
    fakeDb.prescription.findFirst.mockResolvedValue(rxRow());
    const doctor = await as('doctor', DOCTOR);
    const res = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send({ patientId: PATIENT, prescribedOn: '2026-12-23', fileId: UPLOAD_1, medicationDetails: 'Metformin 500 mg twice daily after food' });
    expect(res.status).toBe(201);
    expect(JSON.stringify(outboxEvents())).not.toContain(':family');
    expect(notifications().map((n) => n.recipientId)).not.toContain(FAMILY);
  });

  it('reject: prescription:rejected to the doctor only; the reason never reaches the family', async () => {
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRow()).mockResolvedValue(rxRejected());
    expect((await request(app).post(api(`/prescriptions/${RX}/reject`)).set('Authorization', admin).send({ reason: RX_REJECT_REASON })).status).toBe(200);
    expect(outboxEvents().filter(([e]) => e.startsWith('prescription:')).map(([e, p]) => [e, p.to])).toEqual([['prescription:rejected', [`user:${DOCTOR}`]]]);
    expect(JSON.stringify(outboxEvents())).not.toContain(':family');
    expect(notifications().map((n) => n.recipientId)).toEqual([DOCTOR]);
  });

  it('approve: prescription:approved reaches the family room with no reason; the family notification is the spec text', async () => {
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRow()).mockResolvedValue(rxApproved());
    expect((await request(app).post(api(`/prescriptions/${RX}/approve`)).set('Authorization', admin)).status).toBe(200);
    const [, payload] = outboxEvents().find(([e]) => e === 'prescription:approved')!;
    expect(payload.to).toContain(`patient:${PATIENT}:family`);
    expect(Object.keys(payload.data).sort()).toEqual(['patientId', 'prescriptionId']);
    expect(notifications().find((n) => n.recipientId === FAMILY)).toMatchObject({ type: 'prescription_approved', title: 'New prescription', body: 'Dr. Meera Rao issued a prescription' });
  });
});

describe('family: medical records (never archived)', () => {
  beforeEach(() => serveTable(fakeDb.medicalRecord, recTable, links));

  it('GET /medical-records lists only published records of their patient (familyView accepted)', async () => {
    const res = await request(app).get(api(`/medical-records?patientId=${PATIENT}&familyView=true`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([REC_LIVE]);
    expect(ids((await request(app).get(api('/medical-records')).set('Authorization', otherFamily)).body)).toEqual([REC_OTHERS]);
    expect((await request(app).get(api(`/medical-records?patientId=${OTHER_PATIENT}`)).set('Authorization', family)).status).toBe(404);
  });

  it.each([
    ['archived', REC_ARCHIVED],
    ['another family’s', REC_OTHERS],
  ])('download of an %s record → 404, nothing signed, no audit', async (_label, id) => {
    expect((await request(app).get(api(`/medical-records/${id}/download`)).set('Authorization', family)).status).toBe(404);
    expect(storage.signed).toEqual([]);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('download of their published record → signed URL and an audit row', async () => {
    const res = await request(app).get(api(`/medical-records/${REC_LIVE}/download`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(writeAudit.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ action: 'download', resource: 'medical_record', resourceId: REC_LIVE, performedById: FAMILY })]);
  });

  it('a row that slips past the query (archived) is dropped', async () => {
    fakeDb.medicalRecord.findMany.mockResolvedValue(recTable.filter((r) => r.patientId === PATIENT));
    expect(ids((await request(app).get(api(`/medical-records?patientId=${PATIENT}`)).set('Authorization', family)).body)).toEqual([REC_LIVE]);
  });

  it('family cannot upload records (403)', async () => {
    expect((await request(app).post(api('/medical-records')).set('Authorization', family).send({ patientId: PATIENT, title: 'Scan', type: 'other', fileId: UPLOAD_2 })).status).toBe(403);
  });
});

describe('alerts never reach the family', () => {
  it('family cannot read alerts (403) and no alert event is addressed to a family room', async () => {
    expect((await request(app).get(api('/alerts')).set('Authorization', family)).status).toBe(403);
    expect((await request(app).get(api('/alerts/ffffffff-ffff-4fff-8fff-fffffffffff1')).set('Authorization', family)).status).toBe(403);
    expect((await request(app).post(api('/alerts/emergency')).set('Authorization', family).send({})).status).toBe(403);
  });
});

/* ───────────── Family dashboard and family report: same gate ───────────── */

const patientRow = (id: string) => ({ id, name: id === PATIENT ? 'Lakshmi Devi' : 'Ramesh Gowda', patientCode: 'SHC-P-0001', dateOfBirth: D('1950-03-02'), gender: 'female', photoUpload: null });
/** patient.findFirst with or without an id: only a patient the caller follows through an active link. */
function serveLinkedPatient() {
  fakeDb.patient.findFirst.mockImplementation(async (args: { where: { id?: string; familyLinks: { some: { familyUserId: string; status: string } } } }) => {
    const some = args.where.familyLinks.some;
    const link = links.find((l) => l.familyUserId === some.familyUserId && l.status === some.status && (!args.where.id || l.patientId === args.where.id));
    return link ? patientRow(link.patientId) : null;
  });
}
const ALERT_OF = (cu: string | null, over: Record<string, unknown> = {}) => ({
  id: `ffffffff-ffff-4fff-8fff-${(cu ?? 'emergency000').slice(-12)}`,
  patientId: PATIENT,
  careUpdateId: cu,
  source: cu ? 'concern' : 'emergency',
  status: 'open',
  severity: 'medium',
  title: cu === PENDING_ID ? 'Swollen ankle' : cu === REJECTED_ID ? 'Rejected concern' : cu ? 'Mild cough' : 'Fall at home',
  description: 'details',
  createdAt: new Date('2026-12-24T04:00:00Z'),
  ...over,
});
const alertTable = [
  ALERT_OF(PENDING_ID),
  ALERT_OF(REJECTED_ID),
  ALERT_OF(APPROVED_ID),
  ALERT_OF(APPROVED_ID, { id: 'ffffffff-ffff-4fff-8fff-resolved0001', status: 'resolved', title: 'Old resolved' }),
  ALERT_OF(null),
  ALERT_OF(OTHERS_ID, { patientId: OTHER_PATIENT, title: 'Other family concern' }),
];
/** alert.findMany through the same evaluator: the alert's care update must match the nested where. */
function serveAlerts(cuTable: CareUpdateFixture[] = table) {
  fakeDb.alert.findMany.mockImplementation(async (args: { where: { patientId: string; source: string; status: { in: string[] }; careUpdate: Record<string, unknown> } }) => {
    const w = args.where;
    expect(Object.keys(w).sort()).toEqual(['careUpdate', 'patientId', 'source', 'status']);
    return alertTable.filter((a) => {
      const cu = cuTable.find((c) => c.id === a.careUpdateId);
      return a.patientId === w.patientId && a.source === w.source && w.status.in.includes(a.status) && !!cu && matches(cu as unknown as GatedRow, w.careUpdate, links);
    });
  });
}

describe('family: GET /family/dashboard', () => {
  beforeEach(() => {
    serveLinkedPatient();
    serveAlerts();
  });

  it('latest care update = the approved one (pending and rejected exist); alerts only from approved updates; no emergencies', async () => {
    const res = await request(app).get(api(`/family/dashboard?patientId=${PATIENT}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.patient).toMatchObject({ _id: PATIENT, name: 'Lakshmi Devi', patientCode: 'SHC-P-0001', dateOfBirth: '1950-03-02' });
    expect(res.body.data.latestCareUpdate._id).toBe(APPROVED_ID);
    expect(res.body.data.activeAlerts.map((a: { title: string }) => a.title)).toEqual(['Mild cough']);
    const text = JSON.stringify(res.body);
    for (const leak of [PENDING_ID, REJECTED_ID, OTHERS_ID, 'Swollen ankle', 'Rejected concern', 'Fall at home', 'Other family concern']) expect(text).not.toContain(leak);
    expectClean(res.body);
    expect(storage.signed).toEqual([APPROVED_PHOTO]);
  });

  it('while only pending and rejected updates exist: no latest update and no alerts', async () => {
    const unapproved = table.filter((c) => c.status !== 'approved');
    serveCareUpdates(fakeDb.careUpdate, unapproved, links);
    serveAlerts(unapproved);
    const res = await request(app).get(api('/family/dashboard')).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.latestCareUpdate).toBeNull();
    expect(res.body.data.activeAlerts).toEqual([]);
    expect(storage.signed).toEqual([]);
  });

  it('without patientId: their own patient; another family’s patient (or a bad id) → 404', async () => {
    expect((await request(app).get(api('/family/dashboard')).set('Authorization', otherFamily)).body.data.patient._id).toBe(OTHER_PATIENT);
    expect((await request(app).get(api(`/family/dashboard?patientId=${OTHER_PATIENT}`)).set('Authorization', family)).status).toBe(404);
    expect((await request(app).get(api('/family/dashboard?patientId=nope')).set('Authorization', family)).status).toBe(404);
  });

  it('a removed family link sees no dashboard; staff cannot open it (403)', async () => {
    links[0]!.status = 'removed';
    try {
      expect((await request(app).get(api('/family/dashboard')).set('Authorization', family)).status).toBe(404);
    } finally {
      links[0]!.status = 'active';
    }
    expect((await request(app).get(api('/family/dashboard')).set('Authorization', staff)).status).toBe(403);
  });
});

describe('family: GET /reports?type=patient_summary and its CSV export', () => {
  const q = (patient = PATIENT, extra = '') => `type=patient_summary&patientId=${patient}&startDate=2026-12-01&endDate=2026-12-24${extra}`;
  beforeEach(() => {
    serveLinkedPatient();
    serveTable(fakeDb.prescription, rxTable, links);
  });

  it('counts and records come from approved care updates and approved prescriptions only', async () => {
    const res = await request(app).get(api(`/reports?${q()}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reportType: 'patient_summary', patient: { _id: PATIENT, name: 'Lakshmi Devi' }, dateRange: { startDate: '2026-12-01', endDate: '2026-12-24' } });
    expect(res.body.data.summary).toMatchObject({ totalCareUpdates: 1, concernsRaised: 0, prescriptionsIssued: 1 });
    expect(res.body.data.records).toHaveLength(1);
    expect(res.body.data.records[0]).toMatchObject({ date: '2026-12-24', caretaker: 'Asha Nair', tasksCompleted: ['medication'], vitals: { temperature: 98.6, bloodPressure: '130/85', pulse: 72, spO2: 97 } });
    expectClean(res.body);
    expect(JSON.stringify(res.body)).not.toContain('Swollen ankle');
  });

  it('visit counts: past visits, plus a visit completed before its start time; future scheduled or cancelled ones wait', async () => {
    const at = (date: string, time: string) => ({ date: new Date(`${date}T00:00:00Z`), startTime: new Date(`1970-01-01T${time}:00Z`) });
    fakeDb.visit.findMany.mockResolvedValueOnce([
      { ...at('2026-12-01', '09:00'), status: 'completed' },
      { ...at('2026-12-02', '09:00'), status: 'missed' },
      { ...at('2099-01-01', '09:00'), status: 'completed' }, // checked in early, already done
      { ...at('2099-01-01', '12:00'), status: 'scheduled' },
      { ...at('2099-01-01', '15:00'), status: 'cancelled' },
    ]);
    const res = await request(app).get(api(`/reports?${q()}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.summary).toMatchObject({ totalVisits: 3, completedVisits: 2, missedVisits: 1, cancelledVisits: 0 });
  });

  it('another family’s patient → 404; other report types → 404; over 366 days or no dates → 400 INVALID_DATE_RANGE', async () => {
    expect((await request(app).get(api(`/reports?${q(OTHER_PATIENT)}`)).set('Authorization', family)).status).toBe(404);
    expect((await request(app).get(api(`/reports?type=incidents&patientId=${PATIENT}&startDate=2026-12-01&endDate=2026-12-24`)).set('Authorization', family)).status).toBe(404);
    const long = await request(app).get(api(`/reports?type=patient_summary&patientId=${PATIENT}&startDate=2025-12-01&endDate=2026-12-24`)).set('Authorization', family);
    expect([long.status, long.body.error.code]).toEqual([400, 'INVALID_DATE_RANGE']);
    expect((await request(app).get(api(`/reports?type=patient_summary&patientId=${PATIENT}`)).set('Authorization', family)).body.error.code).toBe('INVALID_DATE_RANGE');
    expect((await request(app).get(api(`/reports?${q()}`)).set('Authorization', staff)).status).toBe(403);
  });

  it('export: CSV of the approved records only, with an audit row (export, report); never another patient or another type', async () => {
    const res = await request(app).get(api(`/reports/export?${q(PATIENT, '&format=csv')}`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="lakshmi_devi_care_report_2026-12-01_2026-12-24.csv"');
    const lines = res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"Asha Nair"');
    // Task categories as English labels, not keys.
    expect(lines[1]).toContain('"Medication"');
    expect(lines[1]).not.toContain('medication');
    expect(writeAudit.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ action: 'export', resource: 'report', resourceId: 'patient_summary', performedById: FAMILY, changes: expect.objectContaining({ patientId: PATIENT, role: 'family' }) })]);

    writeAudit.mockReset();
    expect((await request(app).get(api(`/reports/export?${q(OTHER_PATIENT, '&format=csv')}`)).set('Authorization', family)).status).toBe(404);
    expect((await request(app).get(api(`/reports/export?type=incidents&startDate=2026-12-01&endDate=2026-12-24&format=csv`)).set('Authorization', family)).status).toBe(404);
    expect(writeAudit).not.toHaveBeenCalled();
  });
});

/* ═════════════ Task updates (ADR 0017): one task sent on its own goes through the same gate ═════════════ */

const TASK_PENDING = 'cccccccc-cccc-4ccc-8ccc-0000000000a1';
const TASK_REJECTED = 'cccccccc-cccc-4ccc-8ccc-0000000000a2';
const TASK_WITHDRAWN = 'cccccccc-cccc-4ccc-8ccc-0000000000a3';
const TASK_APPROVED = 'cccccccc-cccc-4ccc-8ccc-0000000000a4';
const TASK_PENDING_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000a1';
const TASK_REJECTED_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000a2';
const TASK_APPROVED_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000a4';
const REVIEWED = { reviewedAt: new Date('2026-12-24T04:10:00Z'), reviewedBy: { id: ADMIN, name: 'Kavya Admin' } };
const taskRow = (over: Record<string, unknown> = {}) =>
  careUpdateRow({
    kind: 'task',
    planTaskId: TASK_A,
    completedAt: new Date('2026-12-24T03:45:00Z'),
    checkInAt: null,
    checkOutAt: null,
    withinRadius: null,
    temperatureF: null,
    bpSystolic: null,
    bpDiastolic: null,
    pulse: null,
    spo2: null,
    bloodSugar: null,
    nutrition: null,
    mobility: null,
    photos: [],
    tasks: [{ id: 'dddddddd-dddd-4ddd-8ddd-0000000000a1', carePlanTaskId: TASK_A, title: 'Give metformin 500 mg', category: 'medication', done: true, note: null }],
    ...over,
  });
const taskTable: CareUpdateFixture[] = [
  taskRow({ id: TASK_PENDING, notes: 'Pending task note', photos: [{ caption: null, upload: fileRef(TASK_PENDING_PHOTO) }] }),
  taskRow({ id: TASK_REJECTED, planTaskId: TASK_B, status: 'rejected', ...REVIEWED, rejectionReason: REJECT_REASON, rejectionCategory: 'incorrect_information', notes: 'Rejected task note', photos: [{ caption: null, upload: fileRef(TASK_REJECTED_PHOTO) }] }),
  taskRow({ id: TASK_WITHDRAWN, planTaskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', status: 'rejected', ...REVIEWED, rejectionReason: REJECT_REASON, rejectionCategory: 'other', withdrawnAt: new Date('2026-12-24T04:20:00Z'), notes: 'Withdrawn task note' }),
  taskRow({ id: TASK_APPROVED, planTaskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', status: 'approved', ...REVIEWED, notes: 'Took the tablet with water', photos: [{ caption: null, upload: fileRef(TASK_APPROVED_PHOTO) }] }),
  ...table,
];
const UNAPPROVED_TASK_TEXT = [TASK_PENDING, TASK_REJECTED, TASK_WITHDRAWN, 'Pending task note', 'Rejected task note', 'Withdrawn task note', 'withdrawn'];

describe('task updates: the family sees a task only after approval', () => {
  beforeEach(() => serveCareUpdates(fakeDb.careUpdate, taskTable, links));

  it('GET /care-updates: approved task and visit report only; never a pending, rejected or withdrawn task, its note or photo', async () => {
    const res = await request(app).get(api(`/care-updates?patientId=${PATIENT}&status=all`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: { _id: string; kind: string }) => [u._id, u.kind])).toEqual([
      [TASK_APPROVED, 'task'],
      [APPROVED_ID, 'visit'],
    ]);
    const text = JSON.stringify(res.body);
    for (const leak of UNAPPROVED_TASK_TEXT) expect(text).not.toContain(leak);
    expectClean(res.body);
    expect(storage.signed.sort()).toEqual([APPROVED_PHOTO, TASK_APPROVED_PHOTO].sort());
  });

  it('GET /care-updates?kind=task: still approved only', async () => {
    const res = await request(app).get(api(`/care-updates?kind=task&status=pending_approval`)).set('Authorization', family);
    expect(res.body.data.map((u: { _id: string }) => u._id)).toEqual([TASK_APPROVED]);
    expect(res.body.data[0]).toMatchObject({ kind: 'task', notes: 'Took the tablet with water', completedAt: '2026-12-24T03:45:00.000Z', tasks: [{ title: 'Give metformin 500 mg', done: true }] });
  });

  it('GET /care-updates/:id: a pending, rejected or withdrawn task → 404 with no photo signed; the approved one → 200', async () => {
    for (const id of [TASK_PENDING, TASK_REJECTED, TASK_WITHDRAWN]) {
      const res = await request(app).get(api(`/care-updates/${id}`)).set('Authorization', family);
      expect(res.status, id).toBe(404);
    }
    expect(storage.signed).toEqual([]);
    const ok = await request(app).get(api(`/care-updates/${TASK_APPROVED}`)).set('Authorization', family);
    expect(ok.status).toBe(200);
    expect(ok.body.data.kind).toBe('task');
    expectClean(ok.body);
  });

  it('GET /family/dashboard: latest update is never an unapproved task', async () => {
    serveLinkedPatient();
    serveAlerts(taskTable);
    serveCareUpdates(fakeDb.careUpdate, taskTable.filter((c) => c.id !== TASK_APPROVED), links);
    const res = await request(app).get(api('/family/dashboard')).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.latestCareUpdate._id).toBe(APPROVED_ID);
    const text = JSON.stringify(res.body);
    for (const leak of UNAPPROVED_TASK_TEXT) expect(text).not.toContain(leak);
    expect(storage.signed).toEqual([APPROVED_PHOTO]);
  });

  it('family report: an approved task adds no record and no count (its task is in the visit report)', async () => {
    serveLinkedPatient();
    serveTable(fakeDb.prescription, rxTable, links);
    const res = await request(app).get(api('/reports?type=patient_summary&patientId=' + PATIENT + '&startDate=2026-12-01&endDate=2026-12-24')).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data.summary.totalCareUpdates).toBe(1);
    expect(res.body.data.records).toHaveLength(1);
  });

  it('the family serializer refuses unapproved task rows', async () => {
    const { toFamilyCareUpdate } = await import('../src/modules/care-updates/care-updates.serializer');
    await expect(toFamilyCareUpdate(taskTable[0]! as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(toFamilyCareUpdate(taskTable[1]! as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('task updates: realtime and notifications', () => {
  it('submit: care-update:submitted (kind task) to admins only; "<caretaker> completed a task"; nothing for the family; the visit is not completed', async () => {
    fakeDb.visit.findFirst.mockResolvedValue(submitVisitRow());
    fakeDb.careUpdate.findFirst.mockReset();
    fakeDb.careUpdate.findFirst.mockImplementation(async (args: { where: { kind?: string } }) => (args.where.kind === 'task' ? null : taskRow({ id: CU })));
    fakeDb.carePlanTask.findMany.mockResolvedValue([{ id: TASK_A, title: 'Give metformin 500 mg', category: 'medication' }]);
    fakeDb.careUpdate.create.mockResolvedValue({ id: CU });
    servePlan(fakeDb);
    fakeDb.user.findMany.mockImplementation(async (args: { where: { role: unknown } }) =>
      args.where.role === 'family' ? [{ id: FAMILY, notificationPreferences: {} }] : [{ id: ADMIN, notificationPreferences: {} }],
    );
    const res = await request(app)
      .post(api('/care-updates/task'))
      .set('Authorization', staff)
      .set('Idempotency-Key', 'gate-task-submit-01')
      .send({ visitId: VISIT, taskId: TASK_A, photoIds: [], note: 'Took the tablet with water', completedAt: '2026-12-24T03:45:00.000Z', clientUpdatedAt: '2026-12-24T03:45:00.000Z' });
    expect(res.status).toBe(201);
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:submitted')!;
    expect(payload).toEqual({ to: ['role:admin'], data: { careUpdateId: CU, kind: 'task', patientId: PATIENT, patientName: 'Lakshmi Devi', caretakerName: 'Asha Nair' } });
    expect(notifications()).toEqual([
      expect.objectContaining({ recipientId: ADMIN, type: 'care_update_submitted', title: 'Asha Nair completed a task for Lakshmi Devi', body: 'Give metformin 500 mg · Pending your review', link: `/approvals?id=${CU}` }),
    ]);
    expect(familyEvents()).toEqual([]);
    expect(familyNotifications()).toEqual([]);
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('reject: to admins and the caretaker only, the caretaker gets a push naming the task; the family is never told', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ kind: 'task', planTaskId: TASK_A }));
    fakeDb.careUpdate.findFirst.mockResolvedValue(taskRow({ id: CU, status: 'rejected', ...REVIEWED, rejectionReason: REJECT_REASON }));
    const res = await request(app).post(api(`/care-updates/${CU}/reject`)).set('Authorization', admin).set('Idempotency-Key', 'gate-task-reject-1').send({ reason: REJECT_REASON, category: 'incorrect_information' });
    expect(res.status).toBe(200);
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:rejected')!;
    expect(payload.to).toEqual(['role:admin', `user:${STAFF}`]);
    expect(payload.data.kind).toBe('task');
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'care_update_rejected', title: 'Task “Give metformin 500 mg” for Lakshmi Devi needs changes — tap to view feedback', body: REJECT_REASON })]);
    expect(familyEvents()).toEqual([]);
    expect(familyNotifications()).toEqual([]);
  });

  it('approve: the family room gets care-update:approved (kind task); the family push has no task name; no push for the caretaker', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ kind: 'task', planTaskId: TASK_A }));
    fakeDb.careUpdate.findFirst.mockResolvedValue(taskRow({ id: CU, status: 'approved', ...REVIEWED }));
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, notificationPreferences: {} }]);
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', 'gate-task-approve1');
    expect(res.status).toBe(200);
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:approved')!;
    expect(payload.to).toEqual(['role:admin', `user:${STAFF}`, FAMILY_ROOM]);
    expect(payload.data).toEqual({ careUpdateId: CU, kind: 'task', patientId: PATIENT, patientName: 'Lakshmi Devi' });
    expect(notifications().filter((n) => n.recipientId === STAFF)).toEqual([]);
    const [n] = familyNotifications();
    expect(n).toMatchObject({ type: 'care_update_approved', title: 'New care update for Lakshmi Devi', link: `/care-timeline?update=${CU}` });
    expect(JSON.stringify(n)).not.toContain('metformin');
  });
});
