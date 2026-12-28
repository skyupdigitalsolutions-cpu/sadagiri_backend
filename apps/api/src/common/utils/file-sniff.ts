/**
 * File type from the bytes, never from the extension or the client's Content-Type (spec: signature inspection).
 * Only the three types the product accepts are recognised; everything else is rejected.
 */
export type SniffedType = { mime: 'image/jpeg'; ext: 'jpg' } | { mime: 'image/png'; ext: 'png' } | { mime: 'application/pdf'; ext: 'pdf' };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffFileType(buf: Buffer): SniffedType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return { mime: 'image/png', ext: 'png' };
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

export interface Dimensions {
  width: number;
  height: number;
}

/** Width/height from the PNG IHDR chunk or the first JPEG SOF marker; null when the header is malformed. */
export function imageDimensions(buf: Buffer, mime: SniffedType['mime']): Dimensions | null {
  if (mime === 'image/png') {
    if (buf.length < 24 || buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (mime === 'image/jpeg') {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      if (marker === 0xff) {
        i += 1; // fill byte
        continue;
      }
      // SOF0–SOF15 carry the frame size, except DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xd9 || marker === 0xda) return null; // end of image / start of scan before any frame header
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  return null;
}

/**
 * PDFs that can run code or carry other files are refused outright: there is no malware scanner yet,
 * and no legitimate ID document or prescription scan needs them.
 */
const ACTIVE_PDF_TOKENS = /\/(JavaScript|JS|Launch|EmbeddedFiles?|RichMedia|XFA)\b/;
export function pdfHasActiveContent(buf: Buffer): boolean {
  return ACTIVE_PDF_TOKENS.test(buf.toString('latin1'));
}

/** Keeps a display name only: no path, no control characters, at most 255 characters. */
export function sanitizeFileName(name: string, ext: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  if (!base) return `file.${ext}`;
  return /\.[A-Za-z0-9]{1,5}$/.test(base) ? base : `${base}.${ext}`;
}
