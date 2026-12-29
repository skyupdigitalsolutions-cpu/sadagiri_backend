import type { Readable } from 'node:stream';
import { env } from '../../config/env';
import { LocalDiskStorage } from './local-storage';
import { S3Storage } from './s3-storage';

export { contentDisposition, variantOf } from './file-variant';

/** A stored file as the rest of the app knows it (from the uploads row). Storage keys never leave the API. */
export interface StoredFileRef {
  id: string;
  storageKey: string;
  mimeType: string;
  fileName: string;
  /** Small JPEG preview (care update photos); null when none was made. */
  thumbnailKey?: string | null;
}

export interface SignOptions {
  /** `inline` for images shown in the app; `attachment` (default for PDFs) for documents. */
  disposition: 'inline' | 'attachment';
  /** Seconds; defaults to FILE_URL_TTL_SECONDS. */
  expiresIn?: number;
  /** `thumbnail` signs the file's thumbnailKey (JPEG) instead of the original. */
  variant?: 'original' | 'thumbnail';
  /**
   * Expire exactly `expiresIn` seconds from now, without the minute rounding that lets caches reuse a URL
   * (which can add up to a minute). For sensitive files with a hard limit (applicant ID documents).
   */
  exact?: boolean;
}

export interface SignedFileUrl {
  url: string;
  expiresIn: number;
}

/**
 * Where file bytes live: local disk in development (STORAGE_DRIVER=local), an S3-compatible private bucket
 * with presigned GET URLs in production (STORAGE_DRIVER=s3). The modules only use this interface.
 */
export interface FileStorage {
  readonly driver: string;
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  /** Stream for the API's own file route (local driver). S3 serves files itself through presigned URLs. */
  read(key: string): Promise<{ stream: Readable; size: number }>;
  remove(key: string): Promise<void>;
  signedUrl(file: StoredFileRef, opts: SignOptions): Promise<SignedFileUrl>;
}

let storage: FileStorage | undefined;

export function getStorage(): FileStorage {
  storage ??= createStorage();
  return storage;
}

/** Tests swap in an in-memory implementation. */
export function setStorage(next: FileStorage): void {
  storage = next;
}

function createStorage(): FileStorage {
  switch (env.STORAGE_DRIVER) {
    case 'local':
      return new LocalDiskStorage(env.STORAGE_LOCAL_DIR);
    case 's3':
      return S3Storage.fromEnv();
  }
}

/** Images are shown inline; everything else downloads. */
export const defaultDisposition = (mimeType: string): SignOptions['disposition'] => (mimeType.startsWith('image/') ? 'inline' : 'attachment');

/** Signed URL for an optional file (avatars, photos): null when there is no file (or no thumbnail, for that variant). */
export async function signedUrlOrNull(file: StoredFileRef | null | undefined, opts?: Partial<SignOptions>): Promise<string | null> {
  if (!file) return null;
  if (opts?.variant === 'thumbnail' && !file.thumbnailKey) return null;
  const signed = await getStorage().signedUrl(file, {
    disposition: opts?.disposition ?? defaultDisposition(file.mimeType),
    ...(opts?.expiresIn ? { expiresIn: opts.expiresIn } : {}),
    ...(opts?.variant ? { variant: opts.variant } : {}),
  });
  return signed.url;
}

/** Prisma select for the columns a StoredFileRef needs. */
export const storedFileSelect = { id: true, storageKey: true, mimeType: true, fileName: true, thumbnailKey: true } as const;
