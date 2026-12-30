// Production build: bundles src/server.ts (and the TypeScript-source workspace packages @fc/*) into
// dist/server.js for plain `node`, plus the production seed (dist/seed-prod.js), the test-deployment sample data
// (dist/seed-staging.js) and the fc_app password tool (dist/set-app-role-password.js). npm dependencies stay
// external and load from node_modules.
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const external = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).filter((d) => !d.startsWith('@fc/'));

await build({
  entryPoints: {
    server: 'src/server.ts',
    'seed-prod': 'prisma/seed/seed-prod.ts',
    'seed-staging': 'prisma/seed/seed-staging.ts',
    'set-app-role-password': 'src/tools/set-app-role-password.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: [...external, ...external.map((d) => `${d}/*`)],
  // Some CommonJS-only code paths call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __fcCreateRequire } from 'node:module'; const require = __fcCreateRequire(import.meta.url);" },
  logLevel: 'info',
});
