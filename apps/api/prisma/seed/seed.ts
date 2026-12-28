/**
 * Seeds the minimum to run: one super_admin and the default settings rows. Safe to run repeatedly.
 *   npm run db:seed -w @fc/api
 * Credentials come from SEED_SUPER_ADMIN_* in .env (defaults: +919000000001 / Admin@123).
 * The password is reset to the seed value on every run, so never run this against production.
 * Settings ("system", "app") are created only when missing: values changed later are kept. Support contacts
 * for GET /app/config come from SEED_CONTACT_* (empty when unset).
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client';
import { hashPassword } from '../../src/modules/auth/password';
import { APP_DEFAULTS, SYSTEM_DEFAULTS } from '../../src/modules/settings/settings.defaults';

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed a production database');
  const url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  const mobile = process.env.SEED_SUPER_ADMIN_MOBILE || '+919000000001';
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD || 'Admin@123';
  const name = process.env.SEED_SUPER_ADMIN_NAME || 'Super Admin';

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const passwordHash = await hashPassword(password);
    const user = await db.user.upsert({
      where: { mobile },
      create: { name, mobile, passwordHash, role: 'super_admin', accountStatus: 'active', approvedAt: new Date() },
      update: { passwordHash, role: 'super_admin', accountStatus: 'active', loginAttempts: 0, lockUntil: null },
      select: { id: true, mobile: true, role: true },
    });
    console.log(`Seeded super_admin ${user.mobile} (${user.id})`);

    const app = {
      ...APP_DEFAULTS,
      contacts: {
        adminDesk: process.env.SEED_CONTACT_ADMIN_DESK || APP_DEFAULTS.contacts.adminDesk,
        helpline: process.env.SEED_CONTACT_HELPLINE || APP_DEFAULTS.contacts.helpline,
        emergency: process.env.SEED_CONTACT_EMERGENCY || APP_DEFAULTS.contacts.emergency,
      },
    };
    // Interfaces have no index signature, hence the widening to Prisma's JSON object type.
    const rows: [string, Prisma.InputJsonObject][] = [['system', { ...SYSTEM_DEFAULTS } as Prisma.InputJsonObject], ['app', app as Prisma.InputJsonObject]];
    for (const [key, value] of rows) {
      const created = await db.setting.createMany({ data: [{ key, value }], skipDuplicates: true });
      console.log(created.count ? `Seeded settings "${key}"` : `Settings "${key}" already exist (kept)`);
    }
  } finally {
    await db.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
