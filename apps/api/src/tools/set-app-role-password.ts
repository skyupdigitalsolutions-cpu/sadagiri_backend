/**
 * Sets the password of the `fc_app` database role (the role the running API connects as; see prisma/sql/roles.sql)
 * from FC_APP_PASSWORD. The container start script runs it after `prisma migrate deploy` and roles.sql, over the
 * owner connection (DIRECT_DATABASE_URL), so the password lives only in the platform's variables, never in git.
 *   Container:  node dist/set-app-role-password.js     (bundled by scripts/build.mjs)
 *
 * Postgres receives a SCRAM-SHA-256 verifier computed here, not the password itself, so the password never
 * reaches the server or its logs. Nothing here prints the password or the verifier. Safe to run on every start.
 */
import 'dotenv/config';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

export const APP_ROLE = 'fc_app';
/** URL-safe characters only, so the password goes into DATABASE_URL without encoding (and SASLprep is a no-op). */
const PASSWORD_RULE = /^[A-Za-z0-9_-]{32,128}$/;
const SCRAM_ITERATIONS = 4096;

/** Problems with FC_APP_PASSWORD (empty when usable). Never echoes the value. */
export function checkAppPassword(password: string | undefined): string[] {
  if (!password) return ['FC_APP_PASSWORD is not set'];
  if (!PASSWORD_RULE.test(password)) return ['FC_APP_PASSWORD must be 32–128 characters of A–Z, a–z, 0–9, "-" and "_"'];
  return [];
}

/** The stored form Postgres uses for SCRAM-SHA-256 (RFC 5802 / RFC 7677): SCRAM-SHA-256$<iter>:<salt>$<StoredKey>:<ServerKey>. */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = SCRAM_ITERATIONS): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** The statement that sets it. The verifier is base64 plus `$:` only, so it can't break out of the literal. */
export function alterRoleSql(verifier: string): string {
  if (!/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier)) throw new Error('unexpected verifier format');
  return `ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD '${verifier}'`;
}

/** Warns when the app's DATABASE_URL doesn't connect as fc_app (it would then bypass the audit-log protections). */
export function appUrlWarning(databaseUrl: string | undefined): string | null {
  try {
    const user = databaseUrl ? decodeURIComponent(new URL(databaseUrl).username) : '';
    return user === APP_ROLE ? null : `DATABASE_URL connects as "${user || '(none)'}", not ${APP_ROLE}: the API would not be limited by roles.sql`;
  } catch {
    return 'DATABASE_URL is not a valid URL';
  }
}

async function main() {
  const problems = checkAppPassword(process.env.FC_APP_PASSWORD);
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exit(1);
  }
  const url = process.env.DIRECT_DATABASE_URL;
  if (!url) throw new Error('DIRECT_DATABASE_URL (the owner connection) is not set');
  const warning = appUrlWarning(process.env.DATABASE_URL);
  if (warning) console.warn(`! ${warning}`);

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    await db.$executeRawUnsafe(alterRoleSql(scramVerifier(process.env.FC_APP_PASSWORD as string)));
    console.log(`Password of the ${APP_ROLE} role set from FC_APP_PASSWORD`);
  } catch (err: unknown) {
    // Report the database's error code only: the message could quote the statement.
    const code = typeof err === 'object' && err && 'code' in err ? String((err as { code: unknown }).code) : 'unknown';
    console.error(`✗ Could not set the ${APP_ROLE} password (error ${code}). Does roles.sql run first, over the owner connection?`);
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

// Run only when executed directly (tests import the functions).
const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (/set-app-role-password\.(ts|js)$/.test(entry)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exit(1);
  });
}
