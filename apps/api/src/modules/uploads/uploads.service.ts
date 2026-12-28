import { createHash, randomUUID } from 'node:crypto';
import { UPLOAD_CONTEXTS, type UploadContext, type UploadedFile } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import type { AuthContext } from '../../common/context';
import { AppError, forbidden, unauthorized } from '../../common/errors';
import { logger } from '../../common/logger';
import { imageDimensions, pdfHasActiveContent, sanitizeFileName, sniffFileType } from '../../common/utils/file-sniff';
import { cleanImage, thumbnail } from '../../infra/images/process-image';
import { getStorage } from '../../infra/storage/storage';
import { MAX_IMAGE_SIDE, UPLOAD_RULES, mayUpload } from './upload-rules';
import { uploadsRepository } from './uploads.repository';

/** Uploads that no form claimed within this window are no longer accepted (and are cleaned up by a job). */
export const CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface IncomingFile {
  buffer: Buffer;
  originalName: string;
}

const invalidFile = (key: string, message: string, extra: { status?: number; details?: Record<string, unknown> } = {}) =>
  new AppError('VALIDATION_ERROR', message, { fieldErrors: { file: key }, ...extra });

export function parseContext(value: unknown): UploadContext {
  if (typeof value === 'string' && (UPLOAD_CONTEXTS as readonly string[]).includes(value)) return value as UploadContext;
  throw new AppError('VALIDATION_ERROR', 'context must be one of UPLOAD_CONTEXTS', { fieldErrors: { context: value ? 'VALIDATION_ERROR' : 'required' } });
}

/** Who may upload this kind of file: anonymous callers only registration documents; roles per context. */
export function assertMayUpload(context: UploadContext, auth: AuthContext | undefined): void {
  const rule = UPLOAD_RULES[context];
  if (mayUpload(rule, auth?.role ?? null)) return;
  throw auth ? forbidden('You cannot upload this kind of file') : unauthorized('Sign in to upload this file');
}

export const uploadsService = {
  async create(file: IncomingFile | undefined, context: UploadContext, auth: AuthContext | undefined): Promise<UploadedFile> {
    assertMayUpload(context, auth);
    const rule = UPLOAD_RULES[context];
    if (!file || file.buffer.length === 0) throw invalidFile('upload.required', 'Attach a file in the "file" field');

    // Type from the bytes only. The client's Content-Type and extension are ignored.
    const sniffed = sniffFileType(file.buffer);
    if (!sniffed || !rule.types.includes(sniffed.mime)) {
      throw invalidFile('upload.type', rule.types.includes('application/pdf') ? 'File must be JPEG, PNG or PDF' : 'File must be a JPEG or PNG image');
    }
    if (file.buffer.length > rule.maxBytes) {
      const maxMb = rule.maxBytes / (1024 * 1024);
      throw invalidFile('upload.size', `File size must not exceed ${maxMb} MB`, { status: 413, details: { maxMb } });
    }

    let width: number | null = null;
    let height: number | null = null;
    let bytes = file.buffer;
    let thumb: Buffer | null = null;
    if (sniffed.mime === 'application/pdf') {
      if (pdfHasActiveContent(file.buffer)) throw invalidFile('upload.type', 'PDFs with scripts, actions or embedded files are not accepted');
    } else {
      const dims = imageDimensions(file.buffer, sniffed.mime);
      if (!dims || dims.width === 0 || dims.height === 0) throw invalidFile('upload.type', 'The image could not be read');
      if (dims.width > MAX_IMAGE_SIDE || dims.height > MAX_IMAGE_SIDE) throw invalidFile('upload.type', `Images may be at most ${MAX_IMAGE_SIDE} px on each side`);
      if (rule.minImageSide && (dims.width < rule.minImageSide || dims.height < rule.minImageSide)) {
        throw invalidFile('staffReg.photoSmall', `Photo must be at least ${rule.minImageSide} × ${rule.minImageSide} pixels`);
      }
      // Upright, and without EXIF/XMP (GPS = the patient's home): only the cleaned bytes are stored.
      try {
        const clean = await cleanImage(file.buffer, sniffed.mime);
        ({ width, height } = clean);
        bytes = clean.data;
        if (rule.thumbnail) thumb = await thumbnail(bytes);
      } catch {
        throw invalidFile('upload.type', 'The image could not be read');
      }
    }

    // Random key; the original name is kept as metadata only.
    const id = randomUUID();
    const now = new Date();
    const folder = `${context}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const storageKey = `${folder}/${id}.${sniffed.ext}`;
    const thumbnailKey = thumb ? `${folder}/${id}_thumb.jpg` : null;
    const storage = getStorage();
    const removeStored = async () => {
      for (const key of [storageKey, thumbnailKey]) if (key) await storage.remove(key).catch((e: unknown) => logger.warn({ err: e, storageKey: key }, 'could not remove orphaned upload'));
    };
    try {
      await storage.put(storageKey, bytes, sniffed.mime);
      if (thumb && thumbnailKey) await storage.put(thumbnailKey, thumb, 'image/jpeg');
    } catch (err) {
      await removeStored();
      throw err;
    }

    try {
      const row = await uploadsRepository.create(getDb(), {
        id,
        ownerId: auth?.userId ?? null,
        context,
        storageKey,
        fileName: sanitizeFileName(file.originalName, sniffed.ext),
        mimeType: sniffed.mime,
        sizeBytes: bytes.length,
        width,
        height,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        thumbnailKey,
      });
      const signed = await storage.signedUrl(row, { disposition: sniffed.mime === 'application/pdf' ? 'attachment' : 'inline' });
      const thumbUrl = row.thumbnailKey ? (await storage.signedUrl(row, { disposition: 'inline', variant: 'thumbnail' })).url : null;
      return { fileId: row.id, url: signed.url, thumbnailUrl: thumbUrl, name: row.fileName, type: row.mimeType, size: row.sizeBytes };
    } catch (err) {
      await removeStored();
      throw err;
    }
  },
};

/** For forms that reference uploads (registration, change requests …): checks and attaches them in the caller's transaction. */
export const uploadClaims = {
  /**
   * The upload exists, belongs to `ownerId` (null = anonymous registration upload), has one of the
   * contexts, is not attached to anything yet and is less than 24 h old; otherwise a field error.
   */
  async require(tx: Tx, fileId: string, opts: { ownerId: string | null; contexts: readonly UploadContext[]; field: string; errorKey: string }) {
    const row = /^[0-9a-f-]{36}$/i.test(fileId)
      ? await uploadsRepository.findClaimable(tx, fileId, { ownerId: opts.ownerId, contexts: opts.contexts, createdAfter: new Date(Date.now() - CLAIM_WINDOW_MS) })
      : null;
    if (!row) throw new AppError('VALIDATION_ERROR', 'The uploaded file was not found or has already been used. Upload it again', { fieldErrors: { [opts.field]: opts.errorKey } });
    return row;
  },

  /** Attaches the uploads to their record and owner. A concurrent claim of the same file → CONFLICT. */
  async attach(tx: Tx, ids: readonly string[], ownerId: string): Promise<void> {
    const unique = [...new Set(ids)];
    if ((await uploadsRepository.markAttached(tx, unique, ownerId)) !== unique.length) {
      throw new AppError('CONFLICT', 'An uploaded file was used by another request at the same time. Upload it again');
    }
  },
};
