import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Readable } from 'node:stream';
import type { FileStorage } from '../../src/infra/storage/storage';

vi.mock('../../src/config/database', async () => {
  const { fakeDb: db } = await import('../helpers/fake-db');
  return { getDb: () => db };
});
const { fakeDb, resetFakeDb } = await import('../helpers/fake-db');
const { setStorage } = await import('../../src/infra/storage/storage');
const { cleanupUploads, staleWhere } = await import('../../src/modules/uploads/upload-cleanup');

class RemovingStorage implements FileStorage {
  readonly driver = 'test';
  readonly removed: string[] = [];
  failOn = new Set<string>();
  async put(): Promise<void> {}
  async read(): Promise<{ stream: Readable; size: number }> {
    throw new Error('not used');
  }
  async remove(key: string): Promise<void> {
    if (this.failOn.has(key)) throw new Error('storage down');
    this.removed.push(key);
  }
  async signedUrl() {
    return { url: 'x', expiresIn: 1 };
  }
}
const NOW = new Date('2026-12-24T12:00:00Z');
const row = (n: number, thumb = false) => ({ id: `55555555-5555-4555-8555-00000000000${n}`, storageKey: `care_update_photo/2026/12/${n}.jpg`, thumbnailKey: thumb ? `care_update_photo/2026/12/${n}_thumb.jpg` : null });

let storage: RemovingStorage;
beforeEach(() => {
  resetFakeDb();
  storage = new RemovingStorage();
  setStorage(storage);
});

describe('uploads.cleanup (hourly)', () => {
  it('selects only unattached uploads older than 24 h that no record references', () => {
    const where = staleWhere(NOW);
    expect(where).toMatchObject({ attachedAt: null, createdAt: { lt: new Date('2026-12-23T12:00:00Z') }, careUpdatePhoto: { is: null }, prescription: { is: null }, userPhoto: { is: null }, messageAttachment: { is: null } });
  });

  it('deletes the row (compare-and-set), then the object and its thumbnail', async () => {
    fakeDb.upload.findMany.mockResolvedValueOnce([row(1, true), row(2)]).mockResolvedValue([]);
    fakeDb.upload.deleteMany.mockResolvedValue({ count: 1 });
    const res = await cleanupUploads(NOW);
    expect(res).toEqual({ deleted: 2, storageErrors: 0 });
    expect(fakeDb.upload.deleteMany).toHaveBeenCalledWith({ where: { id: row(1).id, ...staleWhere(NOW) } });
    expect(storage.removed).toEqual(['care_update_photo/2026/12/1.jpg', 'care_update_photo/2026/12/1_thumb.jpg', 'care_update_photo/2026/12/2.jpg']);
  });

  it('an upload claimed meanwhile (delete matches nothing) keeps its file', async () => {
    fakeDb.upload.findMany.mockResolvedValueOnce([row(1)]).mockResolvedValue([]);
    fakeDb.upload.deleteMany.mockResolvedValue({ count: 0 });
    expect(await cleanupUploads(NOW)).toEqual({ deleted: 0, storageErrors: 0 });
    expect(storage.removed).toEqual([]);
  });

  it('a storage error is logged and counted; the run carries on', async () => {
    fakeDb.upload.findMany.mockResolvedValueOnce([row(1), row(2)]).mockResolvedValue([]);
    fakeDb.upload.deleteMany.mockResolvedValue({ count: 1 });
    storage.failOn.add('care_update_photo/2026/12/1.jpg');
    expect(await cleanupUploads(NOW)).toEqual({ deleted: 2, storageErrors: 1 });
    expect(storage.removed).toEqual(['care_update_photo/2026/12/2.jpg']);
  });

  it('nothing stale → no deletes', async () => {
    expect(await cleanupUploads(NOW)).toEqual({ deleted: 0, storageErrors: 0 });
    expect(fakeDb.upload.deleteMany).not.toHaveBeenCalled();
  });
});
