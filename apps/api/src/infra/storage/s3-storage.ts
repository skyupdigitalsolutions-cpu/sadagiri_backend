import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env';
import { contentDisposition, variantOf } from './file-variant';
import type { FileStorage, SignOptions, SignedFileUrl, StoredFileRef } from './storage';

export interface S3Config {
  bucket: string;
  region: string;
  /** Custom endpoint for S3-compatible services (Supabase Storage: https://<project>.supabase.co/storage/v1/s3). */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style URLs (https://host/bucket/key). Supabase and most S3-compatible services need it. */
  forcePathStyle: boolean;
}

/** The part of S3Client this driver uses, so tests can pass a fake. */
export type S3Sender = Pick<S3Client, 'send'>;
type Presign = typeof getSignedUrl;

/**
 * Production storage: a private S3-compatible bucket. The API uploads the bytes itself (server-side, after
 * checking and cleaning them) and hands out short-lived presigned GET URLs; the bucket is never public and
 * storage keys never leave the API.
 */
export class S3Storage implements FileStorage {
  readonly driver = 's3';

  constructor(
    private readonly config: S3Config,
    private readonly client: S3Sender = new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // Checksums only where S3 requires them. The SDK's default (WHEN_SUPPORTED) adds CRC headers to uploads and
      // `x-amz-checksum-mode` to presigned downloads, which some S3-compatible stores reject or handle differently.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    }),
    private readonly presign: Presign = getSignedUrl,
  ) {}

  static fromEnv(): S3Storage {
    // env.ts guarantees these are set when STORAGE_DRIVER=s3.
    return new S3Storage({
      bucket: env.S3_BUCKET ?? '',
      region: env.S3_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    });
  }

  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: data,
        ContentType: contentType,
        ContentLength: data.length,
        // Responses are per-user signed links: never cache them in shared caches.
        CacheControl: 'private, max-age=300',
      }),
    );
  }

  async read(key: string): Promise<{ stream: Readable; size: number }> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key }));
    if (!(out.Body instanceof Readable)) throw new Error(`S3 object ${key} has no readable body`);
    return { stream: out.Body, size: out.ContentLength ?? 0 };
  }

  async remove(key: string): Promise<void> {
    // Deleting a missing key succeeds on S3, which is what cleanup wants.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
  }

  async signedUrl(file: StoredFileRef, opts: SignOptions): Promise<SignedFileUrl> {
    const target = variantOf(file, opts.variant);
    const ttl = opts.expiresIn ?? env.FILE_URL_TTL_SECONDS;
    // Signed at the start of the current minute, so the same file gets the same URL for up to a minute and
    // image caches can reuse it (as the local driver does). The link still lives at least `ttl` seconds.
    // With `exact`, signed now: the link lives exactly `ttl` seconds.
    const nowMs = Date.now();
    const signingDate = opts.exact ? new Date(nowMs) : new Date(Math.floor(nowMs / 60_000) * 60_000);
    const expiresIn = ttl + Math.ceil((nowMs - signingDate.getTime()) / 1000);
    const disposition = opts.disposition === 'inline' && target.mimeType.startsWith('image/') ? 'inline' : 'attachment';
    const url = await this.presign(
      this.client as S3Client,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: target.key,
        ResponseContentType: target.mimeType,
        ResponseContentDisposition: contentDisposition(disposition, target.fileName),
      }),
      { expiresIn, signingDate },
    );
    return { url, expiresIn: ttl };
  }
}
