import sharp from 'sharp';

/**
 * Every uploaded photo is re-encoded before it is stored:
 * - rotated upright from its EXIF orientation (phones store sideways pixels plus an orientation tag), and
 * - written without any metadata: EXIF (GPS position, which for care photos is the patient's home, device,
 *   time), XMP, IPTC and comments are all dropped. sharp keeps none of it unless asked to.
 * The format stays the same (JPEG → JPEG, PNG → PNG). Thumbnails are small JPEGs.
 */
export type ImageMime = 'image/jpeg' | 'image/png';

export interface CleanImage {
  data: Buffer;
  width: number;
  height: number;
}

/** Decoding limit (pixels). Above any phone camera (200 MP sensors bin to 50 MP); keeps one decode's memory bounded. */
export const MAX_INPUT_PIXELS = 60_000_000;
export const THUMBNAIL_SIDE = 320;

const open = (data: Buffer) => sharp(data, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS, sequentialRead: true });

export async function cleanImage(data: Buffer, mime: ImageMime): Promise<CleanImage> {
  const pipeline = open(data).rotate();
  const out = mime === 'image/png' ? pipeline.png() : pipeline.jpeg({ quality: 88, mozjpeg: true });
  const { data: buffer, info } = await out.toBuffer({ resolveWithObject: true });
  return { data: buffer, width: info.width, height: info.height };
}

/** A JPEG of at most THUMBNAIL_SIDE px on its longer side (never enlarged), from an already cleaned image. */
export async function thumbnail(data: Buffer): Promise<Buffer> {
  return open(data)
    .resize({ width: THUMBNAIL_SIDE, height: THUMBNAIL_SIDE, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 70, mozjpeg: true })
    .toBuffer();
}
