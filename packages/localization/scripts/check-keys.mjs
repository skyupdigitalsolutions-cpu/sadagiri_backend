// Reports translation keys missing in each language compared with English.
// usage: npm run check -w @fc/localization
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'locales');
const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}${k}.`) : [`${p}${k}`]));
const langs = readdirSync(root).filter((d) => d !== 'en');
const namespaces = readdirSync(join(root, 'en')).filter((f) => f.endsWith('.json'));
let total = 0;
for (const lng of langs) {
  const rows = [];
  for (const ns of namespaces) {
    const en = flat(JSON.parse(readFileSync(join(root, 'en', ns), 'utf8')));
    const file = join(root, lng, ns);
    const have = existsSync(file) ? new Set(flat(JSON.parse(readFileSync(file, 'utf8')))) : new Set();
    const missing = en.filter((k) => !have.has(k) && !/^app\.(name|org)$/.test(k));
    if (missing.length) rows.push(`  ${ns.padEnd(20)} ${String(missing.length).padStart(4)} missing`);
    total += missing.length;
  }
  console.log(`${lng}${rows.length ? '' : ': complete'}`);
  rows.forEach((r) => console.log(r));
}
process.exitCode = 0;
console.log(`\n${total} keys fall back (tcy → kn → en, others → en).`);
