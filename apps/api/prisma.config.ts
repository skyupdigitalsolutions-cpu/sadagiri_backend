// Prisma 7 reads connection URLs from here, not from schema.prisma.
// DIRECT_DATABASE_URL (no PgBouncer) is used by migrate; DATABASE_URL by the running app.
import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: env('DIRECT_DATABASE_URL') },
});
