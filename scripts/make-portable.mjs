#!/usr/bin/env node
// Builds the portable zip from the unpacked Windows app that electron-builder leaves in
// release/win-unpacked. The zip holds one folder "AIO Downloader" with the app and an empty
// file "portable" next to the exe; that file makes the app keep its data in "data" beside it.
//
//   node scripts/make-portable.mjs [unpackedDir]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const release = path.join(root, 'release');
const unpacked = path.resolve(process.argv[2] || path.join(release, 'win-unpacked'));
const folder = pkg.productName;
const exe = path.join(unpacked, `${pkg.productName}.exe`);

if (!fs.existsSync(exe)) {
  console.error(`make-portable: ${exe} not found. Run "electron-builder --win" first.`);
  process.exit(1);
}

const stage = path.join(release, 'portable');
const target = path.join(stage, folder);
const zip = path.join(release, `AIO-Downloader-${pkg.version}-portable-x64.zip`);
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(zip, { force: true });
fs.mkdirSync(stage, { recursive: true });
fs.cpSync(unpacked, target, { recursive: true });
fs.writeFileSync(path.join(target, 'portable'), '');
fs.writeFileSync(
  path.join(target, 'README-portable.txt'),
  [
    `${pkg.productName} ${pkg.version} (portable)`,
    '',
    `Start "${pkg.productName}.exe". Nothing is installed.`,
    '',
    'Settings, the download list, logins, logs and the downloaded tools (yt-dlp, FFmpeg, ...)',
    'are kept in the folder "data" next to the exe, so the whole folder can be moved or put',
    'on a USB drive. Keep the folder somewhere you can write to (not under Program Files).',
    '',
    'The empty file "portable" switches this mode on. Without it the app stores its data',
    'in %APPDATA% like the installed version.',
    '',
    'Updates: Help > Check for Updates opens the release page; replace everything in this',
    'folder except "data" with the content of the new zip.',
    '',
  ].join('\r\n'),
);

const sevenZip = require('7zip-bin').path7za;
if (process.platform !== 'win32') fs.chmodSync(sevenZip, 0o755);
const r = spawnSync(sevenZip, ['a', '-tzip', '-mx=7', '-bso0', '-bsp0', zip, folder], { cwd: stage, stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });
if (r.status !== 0) {
  console.error(`make-portable: 7za failed with exit code ${r.status}`);
  process.exit(r.status || 1);
}
console.log(`make-portable: ${path.relative(root, zip)} (${(fs.statSync(zip).size / 1024 / 1024).toFixed(1)} MB)`);
