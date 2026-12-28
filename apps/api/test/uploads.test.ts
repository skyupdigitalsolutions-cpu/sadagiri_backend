import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import type { FileStorage, StoredFileRef } from '../src/infra/storage/storage';

// Per-request client IPs (X-Forwarded-For) keep the per-IP upload limiter out of the way, except where tested.
process.env.TRUST_PROXY = '1';

/* ---------- Mocks: no database; files in memory ---------- */
const uploadsRepo = vi.hoisted(() => ({ create: vi.fn(), findForServing: vi.fn(), findClaimable: vi.fn(), markAttached: vi.fn() }));
vi.mock('../src/modules/uploads/uploads.repository', () => ({ uploadsRepository: uploadsRepo }));
vi.mock('../src/config/database', () => ({ getDb: () => ({}) }));

const { createApp } = await import('../src/app');
const { setStorage } = await import('../src/infra/storage/storage');
const { LocalDiskStorage } = await import('../src/infra/storage/local-storage');
const { createFileToken } = await import('../src/infra/storage/file-token');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { imageDimensions, sanitizeFileName, sniffFileType, pdfHasActiveContent } = await import('../src/common/utils/file-sniff');

/** Real signing (local driver), bytes kept in a Map. */
class MemoryStorage implements FileStorage {
  readonly driver = 'memory';
  readonly files = new Map<string, Buffer>();
  private readonly signer = new LocalDiskStorage('unused');
  async put(key: string, data: Buffer) {
    this.files.set(key, data);
  }
  async read(key: string) {
    const data = this.files.get(key);
    if (!data) throw new Error('missing');
    return { stream: Readable.from([data]), size: data.length };
  }
  async remove(key: string) {
    this.files.delete(key);
  }
  signedUrl(file: StoredFileRef, opts: Parameters<FileStorage['signedUrl']>[1]) {
    return this.signer.signedUrl(file, opts);
  }
}
const storage = new MemoryStorage();
setStorage(storage);

/* ---------- File fixtures ---------- */
/**
 * A real, decodable PNG (grey pixels): uploads are re-encoded with sharp, so images must decode. With padTo,
 * a header-only PNG of that size instead: enough for checks that happen before decoding (size, dimensions).
 */
function png(width: number, height: number, padTo = 0): Buffer {
  if (padTo) {
    const head = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
    head.writeUInt32BE(13, 8);
    head.write('IHDR', 12, 'latin1');
    head.writeUInt32BE(width, 16);
    head.writeUInt32BE(height, 20);
    return padTo > head.length ? Buffer.concat([head, Buffer.alloc(padTo - head.length)]) : head;
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 0, 0, 0, 0], 8); // 8-bit greyscale
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0; // filter byte per row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
function jpeg(width: number, height: number): Buffer {
  // SOI, APP0 (len 16), SOF0 (len 17) with height/width, EOI
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}
const pdf = (extra = '', padTo = 0) => {
  const body = Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog ${extra}>> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
  return padTo > body.length ? Buffer.concat([body, Buffer.alloc(padTo - body.length, 0x20)]) : body;
};
const MB = 1024 * 1024;

const { app } = createApp();
let ip = 0;
const nextIp = () => `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

async function bearer(role: UserRole) {
  return `Bearer ${await signAccessToken({ userId: '33333333-3333-4333-8333-333333333333', role, sessionId: '44444444-4444-4444-8444-444444444444' })}`;
}

function upload(file: Buffer, context: string, opts: { auth?: string; name?: string; type?: string; ip?: string } = {}) {
  const req = request(app).post('/api/v1/uploads').set('X-Forwarded-For', opts.ip ?? nextIp());
  if (opts.auth) req.set('Authorization', opts.auth);
  return req.field('context', context).attach('file', file, { filename: opts.name ?? 'scan.png', contentType: opts.type ?? 'image/png' });
}

beforeEach(() => {
  vi.clearAllMocks();
  uploadsRepo.create.mockImplementation(async (_db: unknown, data: { id: string; storageKey: string; mimeType: string; fileName: string; sizeBytes: number; thumbnailKey: string | null }) => ({
    id: data.id,
    storageKey: data.storageKey,
    mimeType: data.mimeType,
    fileName: data.fileName,
    sizeBytes: data.sizeBytes,
    thumbnailKey: data.thumbnailKey,
  }));
});

/* ───────────── Signature inspection ───────────── */
describe('file type from the bytes', () => {
  it('recognises JPEG, PNG and PDF only', () => {
    expect(sniffFileType(jpeg(10, 10))?.mime).toBe('image/jpeg');
    expect(sniffFileType(png(10, 10))?.mime).toBe('image/png');
    expect(sniffFileType(pdf())?.mime).toBe('application/pdf');
    expect(sniffFileType(Buffer.from('MZ\x90\x00 executable'))).toBeNull();
    expect(sniffFileType(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(sniffFileType(Buffer.from('GIF89a'))).toBeNull();
  });

  it('reads image dimensions from PNG and JPEG headers', () => {
    expect(imageDimensions(png(640, 480), 'image/png')).toEqual({ width: 640, height: 480 });
    expect(imageDimensions(jpeg(1200, 900), 'image/jpeg')).toEqual({ width: 1200, height: 900 });
    expect(imageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0x00]), 'image/jpeg')).toBeNull();
  });

  it('flags PDFs with scripts or embedded files', () => {
    expect(pdfHasActiveContent(pdf())).toBe(false);
    expect(pdfHasActiveContent(pdf('/OpenAction << /S /JavaScript /JS (x) >> '))).toBe(true);
    expect(pdfHasActiveContent(pdf('/Names << /EmbeddedFiles 3 0 R >> '))).toBe(true);
  });

  it('keeps only a safe display name', () => {
    expect(sanitizeFileName('../../etc/passwd', 'pdf')).toBe('passwd.pdf');
    expect(sanitizeFileName('C:\\Users\\me\\Aadhaar card.png', 'png')).toBe('Aadhaar card.png');
    expect(sanitizeFileName('bad<>:"|?*name.jpg', 'jpg')).toBe('badname.jpg');
    expect(sanitizeFileName('', 'png')).toBe('file.png');
  });
});

/* ───────────── POST /uploads ───────────── */
describe('POST /uploads', () => {
  it('accepts an anonymous ID document and returns UploadedFile with a signed URL', async () => {
    const res = await upload(png(800, 500), 'id_document', { name: 'aadhaar.png' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    // size = the stored (re-encoded) bytes; no thumbnail outside care update photos.
    expect(res.body.data).toMatchObject({ name: 'aadhaar.png', type: 'image/png', thumbnailUrl: null });
    expect(res.body.data.size).toBeGreaterThan(0);
    expect(res.body.data.fileId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.data.url).toMatch(/^http:\/\/localhost:3000\/api\/files\/[\w-]+\.[\w-]+$/);
    const saved = uploadsRepo.create.mock.calls[0]![1];
    expect(saved).toMatchObject({ ownerId: null, context: 'id_document', mimeType: 'image/png', width: 800, height: 500 });
    // Random storage key, not the client's file name.
    expect(saved.storageKey).toMatch(/^id_document\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
    expect(storage.files.has(saved.storageKey)).toBe(true);
  });

  it('uses the bytes, not the declared type: a PDF sent as image/png is stored as a PDF', async () => {
    const res = await upload(pdf(), 'relationship_proof', { name: 'proof', type: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ type: 'application/pdf', name: 'proof.pdf' });
  });

  it('rejects a disguised file with upload.type', async () => {
    const res = await upload(Buffer.from('MZ\x90\x00 not really a png'), 'id_document', { name: 'id.png' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR', fieldErrors: { file: 'upload.type' } });
    expect(uploadsRepo.create).not.toHaveBeenCalled();
  });

  it('rejects PDFs with active content', async () => {
    const res = await upload(pdf('/OpenAction << /S /JavaScript /JS (app.alert(1)) >> '), 'id_document', { type: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ file: 'upload.type' });
  });

  it('does not accept a PDF where a photo is expected', async () => {
    const res = await upload(pdf(), 'care_update_photo', { auth: await bearer('caretaker'), type: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ file: 'upload.type' });
  });

  it('limits photos to 5 MB (413 upload.size)', async () => {
    const res = await upload(png(1000, 1000, 5 * MB + 1), 'care_update_photo', { auth: await bearer('nurse') });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR', fieldErrors: { file: 'upload.size' }, details: { maxMb: 5 } });
  });

  it('limits documents to 10 MB (stops reading beyond it)', async () => {
    const ok = await upload(pdf('', 10 * MB), 'id_document', { type: 'application/pdf' });
    expect(ok.status).toBe(201);
    const tooBig = await upload(pdf('', 10 * MB + 1), 'id_document', { type: 'application/pdf' });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error).toMatchObject({ fieldErrors: { file: 'upload.size' }, details: { maxMb: 10 } });
  });

  it('requires profile photos to be at least 200 × 200', async () => {
    const res = await upload(png(150, 400), 'profile_photo', { auth: await bearer('caretaker') });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ file: 'staffReg.photoSmall' });
  });

  it('only lets anonymous callers upload registration files', async () => {
    for (const context of ['care_update_photo', 'emergency_photo', 'prescription', 'medical_record', 'doctor_visit_attachment', 'message_attachment']) {
      const res = await upload(png(300, 300), context);
      expect(res.status, context).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('accepts a staff registration photo without sign-in (5 MB, at least 200 × 200)', async () => {
    const ok = await upload(png(300, 300), 'profile_photo');
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ type: 'image/png' });
    const small = await upload(png(199, 400), 'profile_photo');
    expect(small.status).toBe(400);
    expect(small.body.error.fieldErrors).toEqual({ file: 'staffReg.photoSmall' });
    const big = await upload(png(1000, 1000, 5 * MB + 1), 'profile_photo');
    expect(big.status).toBe(413);
    expect(big.body.error).toMatchObject({ fieldErrors: { file: 'upload.size' }, details: { maxMb: 5 } });
    const pdfPhoto = await upload(pdf(''), 'profile_photo', { type: 'application/pdf' });
    expect(pdfPhoto.body.error.fieldErrors).toEqual({ file: 'upload.type' });
  });

  it('checks the role per context (403), admins may upload any kind', async () => {
    expect((await upload(png(300, 300), 'prescription', { auth: await bearer('family') })).status).toBe(403);
    expect((await upload(png(300, 300), 'care_update_photo', { auth: await bearer('family') })).status).toBe(403);
    expect((await upload(png(300, 300), 'doctor_visit_attachment', { auth: await bearer('caretaker') })).status).toBe(403);
    expect((await upload(png(300, 300), 'message_attachment', { auth: await bearer('family') })).status).toBe(201);
    expect((await upload(png(300, 300), 'prescription', { auth: await bearer('doctor') })).status).toBe(201);
    expect((await upload(png(300, 300), 'medical_record', { auth: await bearer('admin') })).status).toBe(201);
    expect((await upload(png(300, 300), 'id_document', { auth: await bearer('super_admin') })).status).toBe(201);
  });

  it('records the signed-in uploader as owner', async () => {
    await upload(png(300, 300), 'message_attachment', { auth: await bearer('family') });
    expect(uploadsRepo.create.mock.calls[0]![1].ownerId).toBe('33333333-3333-4333-8333-333333333333');
  });

  it('a token that is sent must be valid (401), even on this public endpoint', async () => {
    const res = await upload(png(300, 300), 'id_document', { auth: 'Bearer not-a-jwt' });
    expect(res.status).toBe(401);
  });

  it('validates the context and the presence of a file', async () => {
    const bad = await upload(png(300, 300), 'selfie');
    expect(bad.status).toBe(400);
    expect(bad.body.error.fieldErrors).toEqual({ context: 'VALIDATION_ERROR' });
    const none = await request(app).post('/api/v1/uploads').set('X-Forwarded-For', nextIp()).field('context', 'id_document');
    expect(none.status).toBe(400);
    expect(none.body.error.fieldErrors).toEqual({ file: 'upload.required' });
  });

  it('photos are stored upright and without metadata: EXIF (GPS, device) and orientation are removed', async () => {
    // A 300 × 200 phone photo with orientation 6 (rotate 90°) and a GPS position.
    const photo = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#888888' } })
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Make: 'TestPhone' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 55/1 30/1' } })
      .jpeg()
      .toBuffer();
    const before = await sharp(photo).metadata();
    expect(before.exif?.toString('latin1')).toContain('TestPhone');
    expect(before.orientation).toBe(6);

    const res = await upload(photo, 'care_update_photo', { auth: await bearer('caretaker'), name: 'IMG_0001.jpg', type: 'image/jpeg' });
    expect(res.status).toBe(201);
    const saved = uploadsRepo.create.mock.calls[0]![1];
    const stored = storage.files.get(saved.storageKey)!;
    const after = await sharp(stored).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect(stored.includes(Buffer.from('TestPhone'))).toBe(false);
    // Pixels rotated instead: portrait now, and the row records the upright size and the stored bytes.
    expect([after.width, after.height]).toEqual([200, 300]);
    expect(saved).toMatchObject({ width: 200, height: 300, sizeBytes: stored.length });
  });

  it('care update photos get a ≤ 320 px JPEG thumbnail, stored next to the original and returned as thumbnailUrl', async () => {
    const photo = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#336699' } }).png().toBuffer();
    const res = await upload(photo, 'care_update_photo', { auth: await bearer('nurse') });
    expect(res.status).toBe(201);
    const saved = uploadsRepo.create.mock.calls[0]![1];
    expect(saved.thumbnailKey).toBe(saved.storageKey.replace(/\.png$/, '_thumb.jpg'));
    const thumb = await sharp(storage.files.get(saved.thumbnailKey)!).metadata();
    expect(thumb).toMatchObject({ format: 'jpeg', width: 320, height: 213 });
    expect(res.body.data.thumbnailUrl).toMatch(/\/api\/files\//);
    expect(res.body.data.thumbnailUrl).not.toBe(res.body.data.url);

    // The thumbnail link serves the thumbnail, not the original.
    uploadsRepo.findForServing.mockResolvedValue({ id: res.body.data.fileId, storageKey: saved.storageKey, mimeType: 'image/png', fileName: 'scan.png', thumbnailKey: saved.thumbnailKey });
    const served = await request(app).get(new URL(res.body.data.thumbnailUrl).pathname).buffer(true).parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/jpeg');
    expect(served.headers['content-disposition']).toMatch(/^inline; filename="scan_thumb.jpg"/);
    expect((served.body as Buffer).equals(storage.files.get(saved.thumbnailKey)!)).toBe(true);

    // Other contexts get none.
    uploadsRepo.create.mockClear();
    await upload(photo, 'emergency_photo', { auth: await bearer('caretaker') });
    expect(uploadsRepo.create.mock.calls[0]![1].thumbnailKey).toBeNull();
  });

  it('an image whose header is fine but whose pixels cannot be decoded → 400 upload.type, nothing stored', async () => {
    const before = storage.files.size;
    const res = await upload(png(300, 300, 400), 'id_document');
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ file: 'upload.type' });
    expect(storage.files.size).toBe(before);
  });

  it('removes the stored file when the database insert fails', async () => {
    uploadsRepo.create.mockRejectedValueOnce(new Error('db down'));
    const before = storage.files.size;
    const res = await upload(png(300, 300), 'id_document');
    expect(res.status).toBe(500);
    expect(storage.files.size).toBe(before);
  });

  it('rate-limits anonymous uploads per IP (10 per hour)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await upload(png(300, 300), 'id_document', { ip: '10.200.0.1' })).status);
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

/* ───────────── Signed file links ───────────── */
describe('GET /api/files/:token', () => {
  const file = { id: '55555555-5555-4555-8555-555555555555', storageKey: 'profile_photo/2026/12/x.png', mimeType: 'image/png', fileName: 'me.png' };

  it('serves the file inline (images) with nosniff and a private cache lifetime', async () => {
    storage.files.set(file.storageKey, png(300, 300));
    uploadsRepo.findForServing.mockResolvedValue(file);
    const { url } = await storage.signedUrl(file, { disposition: 'inline' });
    const res = await request(app).get(new URL(url).pathname);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="me.png"/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
  });

  it('PDFs always download as attachments', async () => {
    const doc = { ...file, mimeType: 'application/pdf', fileName: 'rx.pdf', storageKey: 'prescription/2026/12/y.pdf' };
    storage.files.set(doc.storageKey, pdf());
    uploadsRepo.findForServing.mockResolvedValue(doc);
    const { url } = await storage.signedUrl(doc, { disposition: 'inline' });
    const res = await request(app).get(new URL(url).pathname);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('refuses tampered and expired links with 403', async () => {
    const { url } = await storage.signedUrl(file, { disposition: 'inline' });
    const tampered = await request(app).get(`${new URL(url).pathname.slice(0, -2)}xx`);
    expect(tampered.status).toBe(403);
    const expired = createFileToken({ f: file.id, d: 'i', e: Math.floor(Date.now() / 1000) - 1 });
    const res = await request(app).get(`/api/files/${expired}`);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/expired/);
  });

  it('404 when the upload no longer exists', async () => {
    uploadsRepo.findForServing.mockResolvedValue(null);
    const { url } = await storage.signedUrl(file, { disposition: 'inline' });
    expect((await request(app).get(new URL(url).pathname)).status).toBe(404);
  });
});

describe('local storage root', () => {
  it('is apps/api whether the code runs from src/ or from the dist/ bundle', async () => {
    const { findApiRoot } = await import('../src/infra/storage/local-storage');
    const { dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    expect(findApiRoot(resolve(apiRoot, 'src/infra/storage'))).toBe(apiRoot);
    expect(findApiRoot(resolve(apiRoot, 'dist'))).toBe(apiRoot);
  });
});
