import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { env } = await import('../src/config/env');
const { createApp } = await import('../src/app');
const { setStorage } = await import('../src/infra/storage/storage');
const { LocalDiskStorage } = await import('../src/infra/storage/local-storage');
const { signAccessToken } = await import('../src/modules/auth/tokens');

/** Real local signing (no disk access); every signing request is recorded. */
const signer = new LocalDiskStorage('unused');
const signCalls: Array<{ key: string; expiresIn?: number; exact?: boolean }> = [];
setStorage({
  driver: 'test',
  put: async () => undefined,
  read: async () => {
    throw new Error('not used');
  },
  remove: async () => undefined,
  signedUrl: (file, opts) => {
    signCalls.push({ key: file.storageKey, expiresIn: opts.expiresIn, exact: opts.exact });
    return signer.signedUrl(file, opts);
  },
});

const { app } = createApp();
let ip = 0;
const nextIp = () => `10.44.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

const ADMIN_ID = 'adadadad-adad-4ada-8ada-adadadadadad';
const FAM = '11111111-1111-4111-8111-111111111111';
const STAFF = '22222222-2222-4222-8222-222222222222';
const OTHER = '99999999-9999-4999-8999-999999999999';
const PATIENT = '33333333-3333-4333-8333-333333333333';
const LINK = '44444444-4444-4444-8444-444444444444';
const ID_UPLOAD = '55555555-5555-4555-8555-555555555555';
const PROOF_UPLOAD = '66666666-6666-4666-8666-666666666666';
const STAFF_ID_UPLOAD = '77777777-7777-4777-8777-777777777777';

const upload = (id: string, ownerId: string, context: 'id_document' | 'relationship_proof', mimeType: string, fileName: string) => ({
  id,
  ownerId,
  context,
  storageKey: `${context}/2026/12/${id}`,
  mimeType,
  fileName,
  thumbnailKey: null,
  sizeBytes: 182_400,
  createdAt: new Date('2026-12-20T09:30:00Z'),
});

/** One row with every field the selects ask for (list/detail, lifecycle, documents, address). */
function familyRow(over: Record<string, unknown> = {}) {
  return {
    id: FAM,
    name: 'Applicant Family',
    role: 'family',
    mobile: '+919800000101',
    email: null,
    accountStatus: 'pending_approval',
    createdAt: new Date('2026-12-20T09:00:00Z'),
    approvedAt: null,
    governmentIdType: 'aadhaar',
    governmentIdLast4: '4321',
    rejectionReason: null,
    createdById: null,
    addressStreet: '12 Sample Street',
    addressCity: 'Mangaluru',
    addressState: 'Karnataka',
    addressPincode: '575001',
    governmentIdUpload: upload(ID_UPLOAD, FAM, 'id_document', 'image/jpeg', 'id-front.jpg'),
    familyLinks: [
      {
        id: LINK,
        status: 'pending',
        patientId: PATIENT,
        relationship: 'son',
        rejectionReason: null,
        patient: { id: PATIENT, name: 'Sample Patient' },
        relationshipProof: upload(PROOF_UPLOAD, FAM, 'relationship_proof', 'application/pdf', 'proof.pdf'),
      },
    ],
    ...over,
  };
}
function staffRow(over: Record<string, unknown> = {}) {
  return {
    id: STAFF,
    name: 'Applicant Nurse',
    role: 'nurse',
    mobile: '+919800000201',
    email: null,
    accountStatus: 'pending_approval',
    createdAt: new Date('2026-12-21T09:00:00Z'),
    approvedAt: null,
    specialisation: null,
    registrationNumber: null,
    qualification: 'B.Sc Nursing',
    onLeaveUntil: null,
    addressStreet: '4 Sample Road, Udupi',
    governmentIdType: 'pan',
    governmentIdLast4: '987F',
    rejectionReason: null,
    createdById: null,
    clinic: null,
    experience: null,
    _count: { assignments: 0 },
    governmentIdUpload: upload(STAFF_ID_UPLOAD, STAFF, 'id_document', 'application/pdf', 'pan.pdf'),
    familyLinks: [],
    ...over,
  };
}

/** users.findFirst honours the id and the role filter, like the database. */
function serve(...rows: Array<Record<string, unknown>>) {
  fakeDb.user.findFirst.mockImplementation(async (args: { where: { id: string; role?: string | { in: string[] } } }) => {
    const row = rows.find((r) => r.id === args.where.id);
    if (!row) return null;
    const role = args.where.role;
    if (role && (typeof role === 'string' ? role !== row.role : !role.in.includes(row.role as string))) return null;
    return row;
  });
}

const bearer = async (role: UserRole, userId = ADMIN_ID) => `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
const get = async (path: string, role: UserRole | null = 'admin') => {
  const req = request(app).get(`/api/v1${path}`).set('X-Forwarded-For', nextIp());
  if (role) req.set('Authorization', await bearer(role));
  return req;
};
const auditRows = () => (fakeDb.auditLog.create.mock.calls as unknown as Array<[{ data: Record<string, unknown> }]>).map(([a]) => a.data);

beforeEach(() => {
  resetFakeDb();
  signCalls.length = 0;
  env.FILE_URL_TTL_SECONDS = 300;
  serve(familyRow(), staffRow());
});

describe('opening an applicant document', () => {
  it('admin opens a family member’s ID and relationship proof: a signed link (≤ 5 min) and an audit row each', async () => {
    const id = await get(`/family-members/${FAM}/documents/id_document`);
    expect(id.status).toBe(200);
    expect(id.body.data).toEqual({ signedUrl: expect.stringMatching(/\/api\/files\//), expiresIn: 300, fileName: 'id-front.jpg', contentType: 'image/jpeg' });

    const proof = await get(`/family-members/${FAM}/documents/relationship_proof`, 'super_admin');
    expect(proof.status).toBe(200);
    expect(proof.body.data).toMatchObject({ fileName: 'proof.pdf', contentType: 'application/pdf' });
    expect(signCalls.map((c) => c.key)).toEqual([`id_document/2026/12/${ID_UPLOAD}`, `relationship_proof/2026/12/${PROOF_UPLOAD}`]);

    const rows = auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      action: 'download',
      resource: 'user',
      resourceId: FAM,
      resourceLabel: 'Applicant Family',
      performedById: ADMIN_ID,
      changes: { document: 'id_document', uploadId: ID_UPLOAD, subjectRole: 'family', role: 'admin' },
    });
    expect(rows[1]).toMatchObject({ changes: { document: 'relationship_proof', role: 'super_admin' } });
    // Never the link, the token or the ID number.
    const logged = JSON.stringify(rows);
    expect(logged).not.toContain('/api/files/');
    expect(logged).not.toContain(id.body.data.signedUrl.split('/').pop());
    expect(logged).not.toMatch(/governmentId|4321/);
  });

  it('admin opens a care team member’s government ID', async () => {
    const res = await get(`/caretakers/${STAFF}/documents/id_document`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ fileName: 'pan.pdf', contentType: 'application/pdf', expiresIn: 300 });
    expect(auditRows()[0]).toMatchObject({ action: 'download', resource: 'user', resourceId: STAFF, changes: { document: 'id_document', subjectRole: 'nurse' } });
  });

  it('the link lasts 5 minutes at most, even when FILE_URL_TTL_SECONDS is longer', async () => {
    env.FILE_URL_TTL_SECONDS = 3600;
    const res = await get(`/caretakers/${STAFF}/documents/id_document`);
    expect(res.body.data.expiresIn).toBe(300);
    expect(signCalls[0]).toMatchObject({ expiresIn: 300, exact: true });
  });

  it('local driver with exact: the token expires exactly expiresIn seconds from now (no minute rounding)', async () => {
    const { verifyFileToken } = await import('../src/infra/storage/file-token');
    const before = Math.floor(Date.now() / 1000);
    const signed = await signer.signedUrl({ id: ID_UPLOAD, storageKey: 'k', mimeType: 'image/jpeg', fileName: 'a.jpg', thumbnailKey: null }, { disposition: 'inline', expiresIn: 300, exact: true });
    const result = verifyFileToken(signed.url.split('/').pop()!);
    if (!result.ok) throw new Error('token not valid');
    expect(result.payload.e).toBeGreaterThanOrEqual(before + 300);
    expect(result.payload.e).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 300);
    expect(signed.expiresIn).toBeLessThanOrEqual(300);
  });

  it.each(['caretaker', 'nurse', 'doctor', 'family'] as const)('%s → 403 FORBIDDEN, no link, no audit row', async (role) => {
    for (const path of [`/family-members/${FAM}/documents/id_document`, `/caretakers/${STAFF}/documents/id_document`, `/family-members/${FAM}`]) {
      const res = await get(path, role);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(signCalls).toEqual([]);
    expect(fakeDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('signed out → 401', async () => {
    const res = await get(`/family-members/${FAM}/documents/id_document`, null);
    expect(res.status).toBe(401);
    expect(signCalls).toEqual([]);
  });

  it('wrong id, wrong kind, missing file or someone else’s file → 404, nothing signed or audited', async () => {
    serve(
      familyRow(),
      staffRow(),
      // A family member whose ID upload row belongs to another person.
      familyRow({ id: OTHER, governmentIdUpload: upload(ID_UPLOAD, STAFF, 'id_document', 'image/jpeg', 'x.jpg'), familyLinks: [{ ...familyRow().familyLinks[0], relationshipProof: null }] }),
    );
    const cases = [
      `/family-members/${'12345678-1234-4234-8234-123456789012'}/documents/id_document`, // unknown id
      `/family-members/not-a-uuid/documents/id_document`,
      `/family-members/${STAFF}/documents/id_document`, // a staff member through /family-members
      `/caretakers/${FAM}/documents/id_document`, // a family member through /caretakers
      `/caretakers/${STAFF}/documents/relationship_proof`, // staff have no relationship proof
      `/family-members/${FAM}/documents/passport`, // unknown kind
      `/family-members/${OTHER}/documents/id_document`, // file owned by someone else
      `/family-members/${OTHER}/documents/relationship_proof`, // not uploaded
    ];
    for (const path of cases) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(signCalls).toEqual([]);
    expect(fakeDb.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('review details', () => {
  it('GET /family-members/:id: details, masked ID, documents without any link', async () => {
    const res = await get(`/family-members/${FAM}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      _id: FAM,
      name: 'Applicant Family',
      relationship: 'son',
      patient: { _id: PATIENT, name: 'Sample Patient' },
      accountStatus: 'pending_approval',
      govIdType: 'aadhaar',
      govIdLastFour: '4321',
      address: '12 Sample Street, Mangaluru, Karnataka, 575001',
      selfRegistered: true,
      documents: [
        { kind: 'id_document', required: true, file: { fileName: 'id-front.jpg', fileType: 'image/jpeg', fileSize: 182_400, uploadedAt: '2026-12-20T09:30:00.000Z' } },
        { kind: 'relationship_proof', required: true, file: { fileName: 'proof.pdf', fileType: 'application/pdf', fileSize: 182_400, uploadedAt: '2026-12-20T09:30:00.000Z' } },
      ],
    });
    const text = JSON.stringify(res.body.data);
    expect(text).not.toMatch(/url|storage|\/api\/files/i);
    expect(signCalls).toEqual([]);
  });

  it('GET /caretakers/:id: documents and registration details, no link', async () => {
    serve(familyRow(), staffRow({ role: 'doctor', specialisation: 'Cardiology', registrationNumber: 'KMC-00000', clinic: 'Sample Clinic' }));
    const res = await get(`/caretakers/${STAFF}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      role: 'doctor',
      registrationNumber: 'KMC-00000',
      specialization: 'Cardiology',
      clinic: 'Sample Clinic',
      govIdLastFour: '987F',
      selfRegistered: true,
      documents: [{ kind: 'id_document', required: true, file: { fileName: 'pan.pdf', fileType: 'application/pdf' } }],
    });
    expect(JSON.stringify(res.body.data.documents)).not.toMatch(/url/i);
  });

  it('accounts added by an admin: documents are listed as not required', async () => {
    serve(familyRow({ createdById: ADMIN_ID, governmentIdUpload: null }), staffRow());
    const res = await get(`/family-members/${FAM}`);
    expect(res.body.data.selfRegistered).toBe(false);
    expect(res.body.data.documents[0]).toEqual({ kind: 'id_document', required: false, file: null });
  });
});

describe('approve needs the documents', () => {
  const approve = async (path: string) => request(app).post(`/api/v1${path}/approve`).set('X-Forwarded-For', nextIp()).set('Authorization', await bearer('admin'));

  it('self-registered family member without the relationship proof → 409 DOCUMENTS_MISSING, nothing changes', async () => {
    serve(familyRow({ familyLinks: [{ ...familyRow().familyLinks[0], relationshipProof: null }] }));
    const res = await approve(`/family-members/${FAM}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'DOCUMENTS_MISSING', details: { missing: ['relationship_proof'] } });
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.familyLink.updateMany).not.toHaveBeenCalled();
  });

  it('self-registered caretaker, nurse or doctor without the government ID → 409 DOCUMENTS_MISSING', async () => {
    for (const role of ['caretaker', 'nurse', 'doctor']) {
      serve(staffRow({ role, governmentIdUpload: null }));
      const res = await approve(`/caretakers/${STAFF}`);
      expect(res.status, role).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'DOCUMENTS_MISSING', details: { missing: ['id_document'] } });
    }
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
  });

  it('a file owned by someone else doesn’t count as uploaded', async () => {
    serve(staffRow({ governmentIdUpload: upload(STAFF_ID_UPLOAD, OTHER, 'id_document', 'image/png', 'x.png') }));
    expect((await approve(`/caretakers/${STAFF}`)).body.error.code).toBe('DOCUMENTS_MISSING');
  });

  it('with all documents the approval goes through', async () => {
    const res = await approve(`/caretakers/${STAFF}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ status: 'active' });
    const fam = await approve(`/family-members/${FAM}`);
    expect(fam.status).toBe(200);
  });

  it('accounts added by an admin are approved as before, with or without files', async () => {
    serve(staffRow({ createdById: ADMIN_ID, governmentIdUpload: null }));
    const res = await approve(`/caretakers/${STAFF}`);
    expect(res.status).toBe(200);
  });
});
