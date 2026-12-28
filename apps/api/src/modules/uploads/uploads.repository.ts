import type { Db, Tx } from '../../config/database';
import type { UploadContext } from '../../generated/prisma/enums';
import { storedFileSelect } from '../../infra/storage/storage';

type Client = Db | Tx;

export interface NewUpload {
  id: string;
  ownerId: string | null;
  context: UploadContext;
  storageKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  thumbnailKey: string | null;
}

export const uploadsRepository = {
  create(db: Client, data: NewUpload) {
    return db.upload.create({ data, select: { ...storedFileSelect, sizeBytes: true } });
  },

  findForServing(db: Client, id: string) {
    return db.upload.findUnique({ where: { id }, select: storedFileSelect });
  },

  /** An upload that a form may still claim: right owner, one of the contexts, not attached yet, not stale. */
  findClaimable(db: Client, id: string, opts: { ownerId: string | null; contexts: readonly UploadContext[]; createdAfter: Date }) {
    return db.upload.findFirst({
      where: { id, ownerId: opts.ownerId, context: { in: [...opts.contexts] }, attachedAt: null, createdAt: { gte: opts.createdAfter } },
      select: { ...storedFileSelect, context: true },
    });
  },

  /** Marks uploads attached (and hands anonymous ones to their new owner). Returns how many rows changed. */
  async markAttached(db: Client, ids: readonly string[], ownerId: string): Promise<number> {
    const res = await db.upload.updateMany({ where: { id: { in: [...ids] }, attachedAt: null }, data: { attachedAt: new Date(), ownerId } });
    return res.count;
  },
};
