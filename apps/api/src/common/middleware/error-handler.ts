import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { ErrorCode } from '@fc/contracts';
import { Prisma } from '../../generated/prisma/client';
import { AppError } from '../errors';

/** Message of the 404 for paths no route matches (the route test tells these apart from handler 404s). */
export const ROUTE_NOT_FOUND = 'Route not found';

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError('NOT_FOUND', ROUTE_NOT_FOUND));
};

interface HttpishError {
  type?: string;
  status?: number;
  statusCode?: number;
}

/** Turns anything thrown into an AppError. Unknown errors become SERVER_ERROR and are logged with their stack. */
function normalize(err: unknown): { error: AppError; unexpected: boolean } {
  if (err instanceof AppError) return { error: err, unexpected: false };

  // body-parser / express.json
  const e = err as HttpishError;
  if (e?.type === 'entity.parse.failed') return { error: new AppError('VALIDATION_ERROR', 'Malformed JSON body'), unexpected: false };
  if (e?.type === 'entity.too.large') return { error: new AppError('VALIDATION_ERROR', 'Request body too large', { status: 413 }), unexpected: false };

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const map: Record<string, [ErrorCode, string]> = {
      P2002: ['CONFLICT', 'A record with these values already exists'],
      P2025: ['NOT_FOUND', 'Not found'],
      P2034: ['CONFLICT', 'The data changed while saving. Please try again'],
    };
    const hit = map[err.code];
    if (hit) return { error: new AppError(hit[0], hit[1], { cause: err }), unexpected: false };
  }

  return { error: new AppError('SERVER_ERROR', 'Something went wrong. Please try again', { cause: err }), unexpected: true };
}

/**
 * The single error responder: `{ success: false, error: { code, message, fieldErrors?, details?, requestId } }`.
 * Never sends stack traces, SQL or internal messages.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const { error, unexpected } = normalize(err);
  const log = req.log ?? console;
  if (unexpected) log.error({ err }, 'unhandled error');
  else if (error.status >= 500) log.error({ err: error.cause ?? error, code: error.code }, error.message);
  else log.debug({ code: error.code, status: error.status }, error.message);

  if (res.headersSent) return;
  if (error.headers) for (const [k, v] of Object.entries(error.headers)) res.setHeader(k, v);
  res.status(error.status).json({
    success: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      ...(error.details ? { details: error.details } : {}),
      requestId: req.requestId,
    },
  });
};
