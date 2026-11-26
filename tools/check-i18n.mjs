// Verifies that every UI language file defines the same keys as English (the fallback language).
// Usage: node tools/check-i18n.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ClaudeForVisualStudio', 'web', 'js', 'i18n');
const dictionaries = {};
const context = { CV: { i18n: { register: (lang, strings) => { dictionaries[lang] = strings; } } } };
vm.createContext(context);
for (const file of readdirSync(directory).filter((f) => f.endsWith('.js'))) {
  vm.runInContext(readFileSync(join(directory, file), 'utf8'), context, { filename: file });
}

const keysOf = (object, prefix = '') =>
  Object.entries(object).flatMap(([key, value]) =>
    value && typeof value === 'object' && !Array.isArray(value) ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`]);

const reference = new Set(keysOf(dictionaries.en));
let failed = false;
for (const [lang, strings] of Object.entries(dictionaries)) {
  if (lang === 'en') continue;
  const keys = new Set(keysOf(strings));
  const missing = [...reference].filter((k) => !keys.has(k));
  const extra = [...keys].filter((k) => !reference.has(k));
  if (missing.length || extra.length) {
    failed = true;
    console.error(`${lang}: missing [${missing.join(', ')}] extra [${extra.join(', ')}]`);
  } else {
    console.log(`${lang}: ${keys.size} keys, matches en`);
  }
}
process.exit(failed ? 1 : 0);
