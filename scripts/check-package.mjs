#!/usr/bin/env node
// Checks an unpacked build before it is turned into the installer and the portable zip:
// the archive of the app must hold the compiled app and its runtime dependencies and
// nothing else (no sources, tests or downloaded test tools), and the files the app reads
// at runtime must be where it looks for them.
//
//   node scripts/check-package.mjs [unpackedDir]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const unpacked = path.resolve(process.argv[2] || path.join(root, 'release', 'win-unpacked'));
const resources = path.join(unpacked, 'resources');
const archive = path.join(resources, 'app.asar');
const MAX_ARCHIVE_MB = 80;

const problems = [];
if (!fs.existsSync(archive)) {
  console.error(`check-package: ${archive} not found. Run electron-builder first.`);
  process.exit(1);
}

const asar = require('@electron/asar');
const files = [];
(function walk(node, prefix) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, rel);
    else files.push({ path: rel, size: entry.size || 0, unpacked: !!entry.unpacked });
  }
})(asar.getRawHeader(archive).header, '');

const allowedTop = new Set(['out', 'node_modules', 'package.json']);
const foreign = new Map();
for (const f of files) {
  const top = f.path.split('/')[0];
  if (!allowedTop.has(top)) foreign.set(top, (foreign.get(top) || 0) + f.size);
}
if (foreign.size) {
  const list = [...foreign].map(([name, size]) => `${name} (${(size / 1024 / 1024).toFixed(1)} MB)`).join(', ');
  problems.push(`app.asar holds files that do not belong in the app: ${list}. Check "files" in electron-builder.yml.`);
}

const has = (rel) => files.some((f) => f.path === rel);
for (const rel of [pkg.main.replace(/^\.\//, ''), 'out/renderer/index.html', 'package.json']) {
  if (!has(rel)) problems.push(`app.asar lacks ${rel}`);
}
if (!files.some((f) => f.path.startsWith('out/preload/'))) problems.push('app.asar lacks the preload script (out/preload)');
for (const dep of Object.keys(pkg.dependencies || {})) {
  if (!files.some((f) => f.path.startsWith(`node_modules/${dep}/`))) problems.push(`app.asar lacks the runtime dependency ${dep}`);
}

const sizeMb = fs.statSync(archive).size / 1024 / 1024;
if (sizeMb > MAX_ARCHIVE_MB) problems.push(`app.asar is ${sizeMb.toFixed(0)} MB, more than the ${MAX_ARCHIVE_MB} MB the app and its dependencies can account for`);

// Read at runtime from the resources folder (see createAppContext in src/main).
const windows = fs.existsSync(path.join(unpacked, `${pkg.productName}.exe`));
const sevenZip = windows ? 'win/x64/7za.exe' : `linux/${process.arch}/7za`;
for (const rel of [
  'resources/script-runner.cjs',
  'docs/user-guide.md',
  'docs/plugins.md',
  'docs/scripting.md',
  'docs/shortcuts.md',
  'docs/troubleshooting.md',
  'examples/scripts',
  `app.asar.unpacked/node_modules/7zip-bin/${sevenZip}`,
]) {
  if (!fs.existsSync(path.join(resources, rel))) problems.push(`resources/${rel} is missing`);
}

if (!fs.existsSync(path.join(unpacked, 'LICENSE.txt'))) problems.push('LICENSE.txt (the license of the app) is missing next to the exe');

if (problems.length) {
  for (const p of problems) console.error(`check-package: ${p}`);
  process.exit(1);
}
console.log(`check-package: ok (app.asar ${sizeMb.toFixed(1)} MB, ${files.length} files: out, package.json, node_modules)`);
