import 'dotenv/config';
import { z } from 'zod';

/**
 * Validated environment. The process refuses to start with a missing or malformed variable,
 * and lists every problem at once. Nothing else reads `process.env` directly.
 */
const secret = z.string().min(32, 'must be at least 32 characters');
const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const bool = (fallback: boolean) =>
  z
    .preprocess(emptyToUndefined, z.enum(['true', 'false', '1', '0']).optional())
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

/**
 * FCM service account: the JSON key file's contents, raw or base64-encoded (easier to paste into a secret
 * store). Returns the fields FCM HTTP v1 needs, or null when it is not valid.
 */
export function parseServiceAccount(raw: string | undefined): { projectId: string; clientEmail: string; privateKey: string } | null {
  if (!raw) return null;
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  try {
    const j = JSON.parse(text) as { project_id?: unknown; client_email?: unknown; private_key?: unknown };
    if (typeof j.project_id !== 'string' || typeof j.client_email !== 'string' || typeof j.private_key !== 'string') return null;
    return { projectId: j.project_id, clientEmail: j.client_email, privateKey: j.private_key };
  } catch {
    return null;
  }
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    /**
     * Which kind of production deployment this is. `staging` is a test deployment holding sample data only: it
     * may keep SMS and push on the server log (console) instead of real providers. Everything else stays at
     * production strength. Never a default: it must be set on purpose, and only together with NODE_ENV=production.
     */
    APP_ENV: z.preprocess(emptyToUndefined, z.enum(['production', 'staging']).optional()),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /** Number of proxy hops to trust for req.ip (0 = none). Set to 1 behind one load balancer. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    /**
     * Take the client IP from this one request header instead (e.g. `x-real-ip` on Railway, whose edge proxy
     * overwrites it on every request, while its proxy hop count is not fixed). Only for platforms that replace the
     * header; set it with TRUST_PROXY=0. Empty = use the connection address (and TRUST_PROXY).
     */
    CLIENT_IP_HEADER: z.preprocess(emptyToUndefined, z.string().regex(/^[a-z0-9-]+$/, 'must be a lower-case header name').optional()),
    /** Longest a graceful shutdown may take before the process exits anyway (keep below the platform's stop timeout). */
    SHUTDOWN_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(120).default(25),

    DATABASE_URL: z.url(),
    DIRECT_DATABASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),

    REDIS_URL: z.preprocess(emptyToUndefined, z.url().optional()),

    CORS_ORIGINS: z
      .string()
      // Vite dev servers (admin-web, family-web) and Expo web (Metro 8081, legacy webpack 19006).
      .default('http://localhost:5173,http://localhost:5174,http://localhost:8081,http://localhost:19006')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

    JWT_ACCESS_SECRET: secret,
    JWT_RESET_SECRET: secret,
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
    REFRESH_TTL_DAYS: z.coerce.number().int().min(1).default(7),
    REFRESH_TTL_REMEMBER_DAYS: z.coerce.number().int().min(1).default(30),
    REFRESH_COOKIE_NAME: z.string().regex(/^[\w-]+$/).default('fc_rt'),

    HASH_SECRET: secret,
    /** AES-256-GCM key for government ID numbers: 32 random bytes, base64. */
    GOV_ID_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),

    /** Where uploaded files live: `local` (apps/api/storage, development only) or `s3` (private S3-compatible bucket). */
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('storage'),
    /** S3-compatible endpoint; empty = AWS S3. Supabase: https://<project-ref>.supabase.co/storage/v1/s3 */
    S3_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
    S3_REGION: z.string().default('us-east-1'),
    S3_BUCKET: optionalString,
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,
    /** Path-style addressing (https://host/bucket/key); Supabase and MinIO need it. */
    S3_FORCE_PATH_STYLE: bool(true),
    /** Origin the API is reachable at from the apps; signed file URLs are built on it. */
    PUBLIC_BASE_URL: z.url().default('http://localhost:3000'),
    /** HMAC key for signed file URLs (separate from HASH_SECRET so it can be rotated alone). */
    FILE_URL_SECRET: secret,
    FILE_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

    SMS_PROVIDER: z.enum(['console', 'msg91']).default('console'),
    MSG91_AUTH_KEY: optionalString,
    /** MSG91 template id of the OTP SMS (variable `otp`), registered in MSG91 against its DLT template id. */
    MSG91_OTP_TEMPLATE_ID: optionalString,
    /** MSG91 Flow template id for new accounts created by an admin (variables: name, password), DLT-registered. */
    MSG91_WELCOME_TEMPLATE_ID: optionalString,
    /** Attempts per SMS on network errors, timeouts, 429 and 5xx (other errors are not retried). */
    MSG91_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),

    /** Push notifications (infra/push/push.ts): console = written to the API log; fcm = Firebase Cloud Messaging HTTP v1. */
    PUSH_PROVIDER: z.enum(['console', 'fcm']).default('console'),
    /** The Firebase service account key (JSON), raw or base64. Needs the "Firebase Cloud Messaging API" role. */
    FCM_SERVICE_ACCOUNT_JSON: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV && env.NODE_ENV !== 'production') ctx.addIssue({ code: 'custom', path: ['APP_ENV'], message: 'is only used with NODE_ENV=production' });
    if (env.CLIENT_IP_HEADER && env.TRUST_PROXY > 0) ctx.addIssue({ code: 'custom', path: ['CLIENT_IP_HEADER'], message: 'use either CLIENT_IP_HEADER or TRUST_PROXY, not both' });
    if (env.NODE_ENV !== 'production') return;
    // A test deployment (sample data only) may keep SMS and push on the server log; nothing else is relaxed.
    const staging = env.APP_ENV === 'staging';
    if (env.STORAGE_DRIVER === 'local') ctx.addIssue({ code: 'custom', path: ['STORAGE_DRIVER'], message: 'local disk storage is for development only' });
    if (!env.REDIS_URL) ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'is required in production' });
    if (env.SMS_PROVIDER === 'console' && !staging) ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'console is not allowed in production (APP_ENV=staging allows it on a test deployment)' });
    if (env.PUSH_PROVIDER === 'console' && !staging) ctx.addIssue({ code: 'custom', path: ['PUSH_PROVIDER'], message: 'console is not allowed in production (use fcm; APP_ENV=staging allows console on a test deployment)' });
    for (const o of env.CORS_ORIGINS) if (!o.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: `${o} is not https` });
    if (!env.PUBLIC_BASE_URL.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['PUBLIC_BASE_URL'], message: 'must be the https origin of the API' });
  })
  .superRefine((env, ctx) => {
    // Provider settings, checked in every environment once the provider is chosen.
    if (env.STORAGE_DRIVER === 's3' && (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required with STORAGE_DRIVER=s3' });
    }
    if (env.PUSH_PROVIDER === 'fcm' && !parseServiceAccount(env.FCM_SERVICE_ACCOUNT_JSON)) {
      ctx.addIssue({ code: 'custom', path: ['FCM_SERVICE_ACCOUNT_JSON'], message: 'must be the service account JSON (raw or base64) with project_id, client_email and private_key' });
    }
    if (env.SMS_PROVIDER === 'msg91' && (!env.MSG91_AUTH_KEY || !env.MSG91_OTP_TEMPLATE_ID || !env.MSG91_WELCOME_TEMPLATE_ID)) {
      ctx.addIssue({ code: 'custom', path: ['MSG91_AUTH_KEY'], message: 'MSG91_AUTH_KEY, MSG91_OTP_TEMPLATE_ID and MSG91_WELCOME_TEMPLATE_ID are required' });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

/** Validates an environment (process.env, or a test's object) without exiting. */
export function parseEnv(source: Record<string, string | undefined>) {
  return EnvSchema.safeParse(source);
}

function load(): Env {
  const parsed = parseEnv(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    // The logger depends on env, so this one message goes straight to stderr.
    console.error(`Invalid environment configuration (apps/api/.env):\n${lines.join('\n')}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env: Env = load();
export const isProd = env.NODE_ENV === 'production';
/** A production-mode test deployment with sample data (APP_ENV=staging). Production protections all apply. */
export const isStaging = isProd && env.APP_ENV === 'staging';
export const isTest = env.NODE_ENV === 'test';
