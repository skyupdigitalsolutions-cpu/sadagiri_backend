import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const { S3Storage } = await import('../../src/infra/storage/s3-storage');

const config = { bucket: 'fc-files', region: 'ap-south-1', endpoint: 'https://proj.supabase.co/storage/v1/s3', accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test', forcePathStyle: true };
const photo = { id: '55555555-5555-4555-8555-555555555555', storageKey: 'care_update_photo/2026/12/a.jpg', mimeType: 'image/jpeg', fileName: 'IMG 1.jpg', thumbnailKey: 'care_update_photo/2026/12/a_thumb.jpg' };
const rx = { id: '55555555-5555-4555-8555-666666666666', storageKey: 'prescription/2026/12/b.pdf', mimeType: 'application/pdf', fileName: 'rx.pdf', thumbnailKey: null };

/** A mocked SDK: the client records commands, the presigner records what it signed. */
function mocked() {
  const send = vi.fn(async (cmd: unknown) => (cmd instanceof GetObjectCommand ? { Body: Readable.from([Buffer.from('bytes')]), ContentLength: 5 } : {}));
  const presign = vi.fn(async (_c: unknown, cmd: GetObjectCommand, opts: { expiresIn?: number; signingDate?: Date }) => `https://signed.example/${cmd.input.Key}?e=${opts.expiresIn}`);
  const storage = new S3Storage(config, { send } as unknown as S3Client, presign as unknown as typeof getSignedUrl);
  return { send, presign, storage };
}

describe('S3Storage (mocked SDK)', () => {
  it('put: server-side upload to the private bucket with the content type', async () => {
    const { send, storage } = mocked();
    await storage.put('care_update_photo/2026/12/a.jpg', Buffer.from('jpeg'), 'image/jpeg');
    const cmd = send.mock.calls[0]![0] as PutObjectCommand;
    expect(cmd).toBeInstanceOf(PutObjectCommand);
    expect(cmd.input).toMatchObject({ Bucket: 'fc-files', Key: 'care_update_photo/2026/12/a.jpg', ContentType: 'image/jpeg', ContentLength: 4 });
    // No ACL: objects inherit the bucket's private policy.
    expect(cmd.input).not.toHaveProperty('ACL');
  });

  it('remove and read', async () => {
    const { send, storage } = mocked();
    await storage.remove('x/y.png');
    expect(send.mock.calls[0]![0]).toBeInstanceOf(DeleteObjectCommand);
    expect((send.mock.calls[0]![0] as DeleteObjectCommand).input).toEqual({ Bucket: 'fc-files', Key: 'x/y.png' });
    const { size } = await storage.read('x/y.png');
    expect(size).toBe(5);
  });

  it('signedUrl: presigned GET with content type, disposition and filename; at least FILE_URL_TTL_SECONDS', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T10:00:42.500Z') });
    try {
      const { presign, storage } = mocked();
      const signed = await storage.signedUrl(photo, { disposition: 'inline' });
      expect(signed).toEqual({ url: 'https://signed.example/care_update_photo/2026/12/a.jpg?e=343', expiresIn: 300 });
      const [, cmd, opts] = presign.mock.calls[0]!;
      expect(cmd.input).toEqual({ Bucket: 'fc-files', Key: photo.storageKey, ResponseContentType: 'image/jpeg', ResponseContentDisposition: `inline; filename="IMG 1.jpg"; filename*=UTF-8''IMG%201.jpg` });
      // Signed at the start of the minute (stable URL for caches), expiring 300 s after now.
      expect(opts).toEqual({ expiresIn: 343, signingDate: new Date('2026-12-24T10:00:00.000Z') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('signedUrl with exact: signed now, expiring exactly expiresIn seconds later (applicant documents)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T10:00:42.500Z') });
    try {
      const { presign, storage } = mocked();
      const signed = await storage.signedUrl(photo, { disposition: 'inline', expiresIn: 300, exact: true });
      expect(signed.expiresIn).toBe(300);
      expect(presign.mock.calls[0]![2]).toEqual({ expiresIn: 300, signingDate: new Date('2026-12-24T10:00:42.500Z') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the thumbnail variant signs the thumbnail key as a JPEG; PDFs always download', async () => {
    const { presign, storage } = mocked();
    await storage.signedUrl(photo, { disposition: 'inline', variant: 'thumbnail' });
    expect(presign.mock.calls[0]![1].input).toMatchObject({ Key: photo.thumbnailKey, ResponseContentType: 'image/jpeg', ResponseContentDisposition: expect.stringMatching(/^inline; filename="IMG 1_thumb.jpg"/) });
    await storage.signedUrl(rx, { disposition: 'inline', expiresIn: 60 });
    expect(presign.mock.calls[1]![1].input.ResponseContentDisposition).toMatch(/^attachment; filename="rx.pdf"/);
    expect(presign.mock.calls[1]![2].expiresIn).toBeGreaterThanOrEqual(60);
    await expect(storage.signedUrl(rx, { disposition: 'inline', variant: 'thumbnail' })).rejects.toThrow(/no thumbnail/);
  });

  it('a real presign (no network): path-style URL on the S3 endpoint, SigV4 query, response overrides signed', async () => {
    const storage = new S3Storage(config);
    const { url } = await storage.signedUrl(rx, { disposition: 'attachment' });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://proj.supabase.co/storage/v1/s3/fc-files/prescription/2026/12/b.pdf');
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toMatch(/^AKIDTEST\/\d{8}\/ap-south-1\/s3\/aws4_request$/);
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(u.searchParams.get('response-content-disposition')).toMatch(/^attachment; filename="rx.pdf"/);
    expect(u.searchParams.get('response-content-type')).toBe('application/pdf');
  });

  it('Railway bucket settings: virtual-hosted URL, region auto, plain presigned GET', async () => {
    const storage = new S3Storage({ ...config, bucket: 'fc-bucket-a1b2', region: 'auto', endpoint: 'https://t3.storageapi.dev', forcePathStyle: false });
    const { url } = await storage.signedUrl(rx, { disposition: 'attachment', expiresIn: 300, exact: true });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://fc-bucket-a1b2.t3.storageapi.dev/prescription/2026/12/b.pdf');
    expect(u.searchParams.get('X-Amz-Credential')).toMatch(/^AKIDTEST\/\d{8}\/auto\/s3\/aws4_request$/);
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    // Only the standard SigV4 query and the response overrides: nothing S3-compatible stores may reject.
    expect([...u.searchParams.keys()].filter((k) => !/^(X-Amz-(Algorithm|Content-Sha256|Credential|Date|Expires|SignedHeaders|Signature)|x-id|response-content-(type|disposition))$/.test(k))).toEqual([]);
  });
});
