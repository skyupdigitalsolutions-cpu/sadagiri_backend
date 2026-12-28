import type { RequestHandler } from 'express';
import multer from 'multer';
import { AppError } from '../../common/errors';
import { sendData } from '../../common/http';
import { createLimiter } from '../../common/middleware/rate-limit';
import { MAX_UPLOAD_BYTES } from './upload-rules';
import { parseContext, uploadsService } from './uploads.service';

/** Anonymous uploads exist only for registration (two or three files per attempt). */
const anonymousLimiter = createLimiter({ name: 'upload-anon', points: 10, durationSeconds: 3600, message: 'Too many uploads. Please try again later' });
/** Per-user cap (spec: "Large file upload flood → per-user upload limit enforced"). */
const userLimiter = createLimiter({ name: 'upload-user', points: 60, durationSeconds: 3600, message: 'Too many uploads. Please try again later' });

/** Counted before the body is read, so a flood is refused without buffering the files. */
export const uploadRateLimit: RequestHandler = async (req, _res, next) => {
  if (req.auth) await userLimiter.consume(req.auth.userId);
  else await anonymousLimiter.consume(req.ip ?? 'unknown');
  next();
};

/** One `file` part in memory (≤ 10 MB) plus the `context` field; anything else in the form is ignored. */
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, fieldSize: 1024, parts: 8 },
}).single('file');

export const parseMultipart: RequestHandler = (req, res, next) => {
  parser(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        const maxMb = MAX_UPLOAD_BYTES / (1024 * 1024);
        return next(new AppError('VALIDATION_ERROR', `File size must not exceed ${maxMb} MB`, { status: 413, fieldErrors: { file: 'upload.size' }, details: { maxMb } }));
      }
      return next(new AppError('VALIDATION_ERROR', 'Send one file in the "file" field and the upload context in "context"', { fieldErrors: { file: 'upload.required' } }));
    }
    return next(err);
  });
};

export const uploadsController = {
  create: (async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const context = parseContext(body.context);
    const file = req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : undefined;
    sendData(res, await uploadsService.create(file, context, req.auth), 201);
  }) satisfies RequestHandler,
};
