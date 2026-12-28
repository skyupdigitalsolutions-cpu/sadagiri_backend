import type { SignOptions, StoredFileRef } from './storage';

/** The storage key and content type a signed URL points at (the original or its thumbnail). */
export function variantOf(file: StoredFileRef, variant: SignOptions['variant']): { key: string; mimeType: string; fileName: string } {
  if (variant === 'thumbnail') {
    if (!file.thumbnailKey) throw new Error(`Upload ${file.id} has no thumbnail`);
    return { key: file.thumbnailKey, mimeType: 'image/jpeg', fileName: file.fileName.replace(/\.[^.]*$/, '') + '_thumb.jpg' };
  }
  return { key: file.storageKey, mimeType: file.mimeType, fileName: file.fileName };
}

/** RFC 6266 Content-Disposition value (ASCII fallback + UTF-8 form). */
export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
