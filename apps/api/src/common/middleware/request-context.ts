import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;
export const LANGUAGES = ['en', 'hi', 'kn', 'ta', 'te', 'tcy'] as const;

/** Assigns `req.requestId` (echoed as `x-request-id`) and `req.language`. Runs first. */
export const requestContext: RequestHandler = (req, res, next) => {
  const incoming = req.get('x-request-id');
  req.requestId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('x-request-id', req.requestId);

  const accepted = (req.get('accept-language') ?? '')
    .split(',')
    .map((part) => part.split(';')[0]?.trim().toLowerCase().split('-')[0] ?? '');
  req.language = accepted.find((l): l is (typeof LANGUAGES)[number] => (LANGUAGES as readonly string[]).includes(l)) ?? 'en';
  next();
};
