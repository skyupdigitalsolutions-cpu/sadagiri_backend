import { getDb } from '../../config/database';
import { logger } from '../../common/logger';
import { enqueue, registerJob } from '../../jobs/queue';
import { getStorage } from '../../infra/storage/storage';
import { CLAIM_WINDOW_MS } from './uploads.service';

/**
 * Hourly: uploads that no form claimed within CLAIM_WINDOW_MS (24 h) are deleted: the row, then the stored
 * object and its thumbnail. They can no longer be claimed (uploadClaims refuses stale uploads), so nothing can
 * reference them later. The row is deleted with a compare-and-set (still unattached, no record pointing at it),
 * so a sweep racing a claim, or two API processes sweeping at once, never removes a file in use.
 */
const EVERY_MS = 60 * 60_000;
const BATCH = 200;

/** Unattached, older than the claim window, and (belt and braces) not referenced by any record. */
export function staleWhere(now: Date) {
  return {
    attachedAt: null,
    createdAt: { lt: new Date(now.getTime() - CLAIM_WINDOW_MS) },
    userGovernmentId: { is: null },
    userPhoto: { is: null },
    patientPhoto: { is: null },
    familyLinkProof: { is: null },
    careUpdatePhoto: { is: null },
    alertPhoto: { is: null },
    prescription: { is: null },
    medicalRecord: { is: null },
    doctorVisitFile: { is: null },
    messageAttachment: { is: null },
    profileChange: { is: null },
  } as const;
}

export async function cleanupUploads(now = new Date()): Promise<{ deleted: number; storageErrors: number }> {
  const db = getDb();
  const storage = getStorage();
  let deleted = 0;
  let storageErrors = 0;
  // Batches until none are left, so a backlog clears in one run.
  for (;;) {
    const stale = await db.upload.findMany({ where: staleWhere(now), select: { id: true, storageKey: true, thumbnailKey: true }, orderBy: { createdAt: 'asc' }, take: BATCH });
    if (!stale.length) break;
    let removedThisBatch = 0;
    for (const u of stale) {
      const gone = await db.upload.deleteMany({ where: { id: u.id, ...staleWhere(now) } });
      if (!gone.count) continue;
      removedThisBatch += 1;
      deleted += 1;
      for (const key of [u.storageKey, u.thumbnailKey]) {
        if (!key) continue;
        await storage.remove(key).catch((err: unknown) => {
          // The row is gone; an object left behind costs storage but is unreachable (no row, no signed URL).
          storageErrors += 1;
          logger.warn({ err, uploadId: u.id }, 'stale upload: storage object not removed');
        });
      }
    }
    if (removedThisBatch === 0 || stale.length < BATCH) break;
  }
  if (deleted) logger.info({ deleted, storageErrors }, 'stale uploads removed');
  return { deleted, storageErrors };
}

registerJob('uploads.cleanup', async () => {
  await cleanupUploads();
});

let timer: NodeJS.Timeout | undefined;
const tick = () => {
  // One run per hour across processes (BullMQ dedupes by jobId); in-process without Redis.
  enqueue('uploads.cleanup', {}, { jobId: `uploads-cleanup-${Math.floor(Date.now() / EVERY_MS)}` }).catch((err: unknown) => logger.warn({ err }, 'could not queue the upload cleanup'));
};

export function startUploadCleanup(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, EVERY_MS).unref();
}

export function stopUploadCleanup(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
