import { Router, type RequestHandler } from 'express';
import { pipeline } from 'node:stream/promises';
import { getDb } from '../../config/database';
import { AppError, notFound } from '../../common/errors';
import { verifyFileToken } from '../../infra/storage/file-token';
import { contentDisposition, getStorage, variantOf } from '../../infra/storage/storage';
import { uploadsRepository } from './uploads.repository';

/**
 * `GET /api/files/:token`: serves a file from local storage for a valid signed token (local driver only;
 * with S3 the presigned URL goes straight to the bucket). Outside /api/v1: not part of the app contract.
 * The token is the authorisation: whoever received the URL from an authorised response may use it until
 * it expires (default 5 minutes).
 */
const serveFile: RequestHandler = async (req, res) => {
  const token = String(req.params.token ?? '');
  const result = verifyFileToken(token);
  if (!result.ok) {
    throw new AppError('FORBIDDEN', result.reason === 'expired' ? 'This link has expired. Request the file again' : 'Invalid file link');
  }

  const file = await uploadsRepository.findForServing(getDb(), result.payload.f);
  if (!file) throw notFound('File not found');

  if (result.payload.v === 't' && !file.thumbnailKey) throw notFound('File not found');
  const target = variantOf(file, result.payload.v === 't' ? 'thumbnail' : 'original');
  const { stream, size } = await getStorage()
    .read(target.key)
    .catch(() => {
      throw notFound('File not found');
    });

  const remaining = Math.max(0, result.payload.e - Math.floor(Date.now() / 1000));
  res.status(200);
  res.setHeader('Content-Type', target.mimeType);
  res.setHeader('Content-Length', String(size));
  res.setHeader('Content-Disposition', contentDisposition(result.payload.d === 'i' && target.mimeType.startsWith('image/') ? 'inline' : 'attachment', target.fileName));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', `private, max-age=${remaining}`);
  // Files are shown by the web apps (another origin in development) and the mobile apps.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  await pipeline(stream, res);
};

export function filesRouter(): Router {
  const router = Router();
  router.get('/:token', serveFile);
  return router;
}
