// Writes the CHANGELOG.md section of one version to a file (the text of its GitHub release).
//   node scripts/release-notes.mjs <version> <output file>
// The file is empty when the changelog has no section for that version.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [version, out] = process.argv.slice(2);
if (!version || !out) {
  console.error('usage: node scripts/release-notes.mjs <version> <output file>');
  process.exit(2);
}

const lines = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').split(/\r?\n/);
const start = lines.findIndex((l) => l.trim() === `## ${version}`);
let notes = '';
if (start >= 0) {
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  notes = `${(end >= 0 ? rest.slice(0, end) : rest).join('\n').trim()}\n`;
}
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, notes);
console.log(notes ? `release notes for ${version}: ${notes.split('\n').length - 1} lines` : `no changelog section for ${version}`);
