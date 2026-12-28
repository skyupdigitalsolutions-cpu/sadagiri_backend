import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { env } from './env';
import { logger } from '../common/logger';

/**
 * One Prisma client per process, over node-postgres. DATABASE_URL is the Supabase transaction pooler
 * (PgBouncer mode): node-postgres sends unnamed statements, which the pooler supports.
 * `passwordHash` is never selected unless a query asks for it with `omit: { passwordHash: false }`.
 */
function createClient() {
  const adapter = new PrismaPg({ connectionString: env.DATABASE_URL, max: 10 });
  return new PrismaClient({
    adapter,
    omit: { user: { passwordHash: true } },
    log: [
      { level: 'warn', emit: 'event' },
      { level: 'error', emit: 'event' },
    ],
  });
}

export type Db = ReturnType<typeof createClient>;
/** Transaction client passed to repositories inside `db.$transaction(async (tx) => …)`. */
export type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0];

let client: Db | undefined;

/** Lazily created: importing the app (e.g. in tests) never opens a connection. */
export function getDb(): Db {
  if (!client) {
    client = createClient();
    client.$on('warn', (e) => logger.warn({ prisma: e.message }, 'prisma warning'));
    client.$on('error', (e) => logger.error({ prisma: e.message }, 'prisma error'));
  }
  return client;
}

export async function disconnectDb(): Promise<void> {
  if (client) await client.$disconnect();
  client = undefined;
}
