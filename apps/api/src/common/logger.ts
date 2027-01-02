import { pino, type LoggerOptions } from 'pino';
import { env, isProd } from '../config/env';

/** Paths never written to logs (spec: auth headers, cookies, passwords, tokens, OTPs, government IDs). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.confirmPassword',
  '*.token',
  '*.refreshToken',
  '*.resetToken',
  '*.otp',
  '*.governmentIdNumber',
  '*.passwordHash',
  // Caretaker sign-in locations are for admins only (ADR 0016)
  '*.location',
  '*.latitude',
  '*.longitude',
];

const options: LoggerOptions = {
  level: env.LOG_LEVEL,
  base: { service: 'fc-api' },
  redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  timestamp: pino.stdTimeFunctions.isoTime,
};

export const logger = isProd || env.NODE_ENV === 'test'
  ? pino(options)
  : pino({ ...options, transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,service' } } });

export type Logger = typeof logger;
