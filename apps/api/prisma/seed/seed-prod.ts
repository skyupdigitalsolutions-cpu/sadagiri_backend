/**
 * Production seed: the first super admin and the default settings rows. Nothing else, never test data.
 *   Container:  node dist/seed-prod.js          (bundled by scripts/build.mjs)
 *   Source:     npm run db:seed:prod -w @fc/api
 *
 * Reads PROD_SUPER_ADMIN_MOBILE (+91…), PROD_SUPER_ADMIN_NAME and PROD_SUPER_ADMIN_PASSWORD, plus the optional
 * support contacts SEED_CONTACT_ADMIN_DESK / SEED_CONTACT_HELPLINE / SEED_CONTACT_EMERGENCY. Connects with
 * DIRECT_DATABASE_URL (or DATABASE_URL).
 *
 * Safe to run again: an existing user with that mobile is left untouched (the password is never reset), and
 * settings rows are created only when missing. It refuses a weak password, the development seed password and
 * a mobile number that already belongs to someone who isn't a super admin.
 *
 * The contract has no "must change password" flag (User has no such field and login has no such step), so
 * the first sign-in cannot force a change. Sign in at once, change the password in Profile → Security, and
 * then delete PROD_SUPER_ADMIN_PASSWORD from wherever it was set (docs/deploy.md, "Production seed").
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { strongPasswordSchema } from '@fc/validation';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client';
import { hashPassword } from '../../src/modules/auth/password';
import { APP_DEFAULTS, SYSTEM_DEFAULTS } from '../../src/modules/settings/settings.defaults';

/** Passwords published in this repository (the dev seed and .env.example). */
const KNOWN_PASSWORDS = new Set(['Admin@123', 'ChangeMe@123', 'Password@123']);
const INDIAN_MOBILE = /^\+91[6-9]\d{9}$/;

export interface ProdSeedInput {
  mobile: string;
  name: string;
  password: string;
  contacts: { adminDesk?: string; helpline?: string; emergency?: string };
}

/** Validates the environment; returns the problems (empty when ready). Never echoes the password. */
export function checkInput(e: Record<string, string | undefined>): { input?: ProdSeedInput; problems: string[] } {
  const problems: string[] = [];
  const mobile = (e.PROD_SUPER_ADMIN_MOBILE ?? '').trim();
  const name = (e.PROD_SUPER_ADMIN_NAME ?? '').trim();
  const password = e.PROD_SUPER_ADMIN_PASSWORD ?? '';
  if (!INDIAN_MOBILE.test(mobile)) problems.push('PROD_SUPER_ADMIN_MOBILE must be an Indian mobile in E.164 form, e.g. +919876543210');
  if (name.length < 2 || name.length > 100) problems.push('PROD_SUPER_ADMIN_NAME is required (2–100 characters)');
  if (!strongPasswordSchema.safeParse(password).success || password.length < 12) {
    problems.push('PROD_SUPER_ADMIN_PASSWORD must be at least 12 characters with upper and lower case letters, a digit and a symbol');
  }
  if (KNOWN_PASSWORDS.has(password) || password === e.SEED_SUPER_ADMIN_PASSWORD) problems.push('PROD_SUPER_ADMIN_PASSWORD must not be a development or example password');
  if (problems.length) return { problems };
  return {
    problems,
    input: { mobile, name, password, contacts: { adminDesk: e.SEED_CONTACT_ADMIN_DESK, helpline: e.SEED_CONTACT_HELPLINE, emergency: e.SEED_CONTACT_EMERGENCY } },
  };
}

type SeedDb = Pick<PrismaClient, 'user' | 'setting'>;

export async function seedProduction(db: SeedDb, input: ProdSeedInput, log: (line: string) => void = console.log): Promise<void> {
  const existing = await db.user.findUnique({ where: { mobile: input.mobile }, select: { id: true, role: true } });
  if (existing && existing.role !== 'super_admin') throw new Error(`${input.mobile} already belongs to a ${existing.role} account; choose another mobile`);
  if (existing) {
    log(`Super admin ${input.mobile} already exists (${existing.id}); left unchanged`);
  } else {
    const user = await db.user.create({
      data: { name: input.name, mobile: input.mobile, passwordHash: await hashPassword(input.password), role: 'super_admin', accountStatus: 'active', approvedAt: new Date() },
      select: { id: true },
    });
    log(`Created super admin ${input.mobile} (${user.id}). Sign in, change the password, then remove PROD_SUPER_ADMIN_PASSWORD`);
  }

  const app = {
    ...APP_DEFAULTS,
    contacts: {
      adminDesk: input.contacts.adminDesk || APP_DEFAULTS.contacts.adminDesk,
      helpline: input.contacts.helpline || APP_DEFAULTS.contacts.helpline,
      emergency: input.contacts.emergency || APP_DEFAULTS.contacts.emergency,
    },
  };
  const rows: [string, Prisma.InputJsonObject][] = [
    ['system', { ...SYSTEM_DEFAULTS } as Prisma.InputJsonObject],
    ['app', app as Prisma.InputJsonObject],
  ];
  for (const [key, value] of rows) {
    const created = await db.setting.createMany({ data: [{ key, value }], skipDuplicates: true });
    log(created.count ? `Created settings "${key}"` : `Settings "${key}" already exist (kept)`);
  }
}

async function main() {
  const { input, problems } = checkInput(process.env);
  if (!input) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exit(1);
  }
  const url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('DIRECT_DATABASE_URL (or DATABASE_URL) is not set');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    await seedProduction(db, input);
  } finally {
    await db.$disconnect();
  }
}

// Run only when executed directly (tests import the functions).
const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (/seed-prod\.(ts|js)$/.test(entry)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
