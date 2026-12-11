// End-to-end pass on the real application: Playwright drives Electron against the local test
// server and checks what ends up on disk. Run with `npm run test:e2e` after `npm run build`
// (on Linux without a display: `xvfb-run -a npm run test:e2e`).
//
//   E2E_SCALE=2       render at twice the size (sharper screenshots)
//   E2E_ONLY=a,b      run only the scenarios whose name contains one of these words
//   E2E_KEEP=1        keep the working folder (tests/.tmp/e2e) for inspection
//   E2E_APP=<exe>     drive a packaged build (e.g. release/win-unpacked/AIO Downloader.exe)
//                     instead of the development build in out/
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { content, sha256, startTestServer } from '../integration/server.ts';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = path.join(ROOT, 'tests', '.tmp', 'e2e');
const SHOTS = path.join(ROOT, 'tests', 'e2e', 'screenshots');
const SCALE = Number(process.env.E2E_SCALE || 1);
const ONLY = (process.env.E2E_ONLY || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const WIN = process.platform === 'win32';
const PACKAGED = process.env.E2E_APP ? path.resolve(process.env.E2E_APP) : '';

// ---------------------------------------------------------------- tools

function which(name) {
  const r = spawnSync(WIN ? 'where' : 'which', [name], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : '';
}

function tool(name) {
  const local = path.join(ROOT, 'tests', '.tmp', 'bin', WIN ? `${name}.exe` : name);
  return fs.existsSync(local) ? local : which(name);
}

const TOOLS = { 'yt-dlp': tool('yt-dlp'), ffmpeg: tool('ffmpeg'), ffprobe: tool('ffprobe'), rclone: tool('rclone'), aria2c: tool('aria2c') };

// ---------------------------------------------------------------- small helpers

const results = [];
let page;
let app;
let server;
let shotNo = 0;
const consoleErrors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => process.stdout.write(`${msg}\n`);

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function shot(name) {
  // Let switches, tabs and progress bars finish their transitions.
  await sleep(350);
  shotNo += 1;
  const file = path.join(SHOTS, `${String(shotNo).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

/** Calls the application API exactly like the renderer does. */
async function call(method, ...args) {
  const r = await page.evaluate(([m, a]) => window.aioBridge.invoke(m, a), [method, args]);
  if (!r.ok) throw new Error(`${method}: ${r.error}`);
  return r.value;
}

async function tasks() {
  return call('listTasks');
}

async function taskByName(name) {
  return (await tasks()).find((t) => t.name === name || t.url.includes(name));
}

async function waitTask(name, pred, what, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await taskByName(name);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  throw new Error(`"${name}" did not become ${what} within ${timeoutMs / 1000} s (status: ${last ? `${last.status}${last.error ? `, ${last.error}` : ''}` : 'not in the list'})`);
}

const waitDone = async (name, timeoutMs) => {
  const t = await waitTask(name, (x) => x.status === 'completed' || x.status === 'failed', 'completed', timeoutMs);
  assert(t.status === 'completed', `"${name}" failed: ${t.error}`);
  return t;
};

function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const toolbar = () => page.getByRole('toolbar', { name: 'Download actions' });
const dialog = () => page.getByRole('dialog');
const row = (name) => page.locator('.trow', { hasText: name }).first();

async function openAdd(item) {
  await page.keyboard.press('Escape');
  await toolbar().getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
  await dialog().waitFor();
}

async function gotoPage(label) {
  await page.locator('.nav-item', { hasText: label }).first().click();
}

async function clearList() {
  const all = await tasks();
  if (all.length) await call('removeTasks', all.map((t) => t.id), false);
}

async function scenario(name, fn, needs = []) {
  if (ONLY.length && !ONLY.some((w) => name.toLowerCase().includes(w))) return;
  const missing = needs.filter((n) => !TOOLS[n]);
  if (missing.length) {
    results.push({ name, status: 'skipped', note: `${missing.join(', ')} not available` });
    log(`- skipped  ${name} (${missing.join(', ')} not available)`);
    return;
  }
  const started = Date.now();
  try {
    await fn();
    results.push({ name, status: 'passed', ms: Date.now() - started });
    log(`✓ passed   ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  } catch (err) {
    const file = await shot(`FAILED-${name.replace(/[^a-z0-9]+/gi, '-')}`).catch(() => '');
    // Playwright appends a long call log; the first lines say what went wrong.
    const message = String(err.message).split('\n').slice(0, 4).join('\n           ');
    results.push({ name, status: 'failed', note: message });
    log(`✗ FAILED   ${name}: ${message}${file ? `\n           screenshot: ${file}` : ''}`);
    // Leave no dialog behind for the next scenario.
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape').catch(() => {});
  }
}

// ---------------------------------------------------------------- fixtures

function buildFixtures(root) {
  fs.mkdirSync(root, { recursive: true });
  if (!TOOLS.ffmpeg) return;
  const VIDEO = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-pix_fmt', 'yuv420p'];
  const AUDIO = ['-c:a', 'aac', '-b:a', '64k'];
  const picture = (size, seconds) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25`, '-t', String(seconds)];
  const tone = (seconds) => ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', String(seconds)];
  const hls = (dir, args) => {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync(TOOLS.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args, '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', path.join(dir, 'seg%03d.ts'), path.join(dir, 'index.m3u8')], {
      stdio: 'pipe',
    });
  };
  // Plain stream: 12 s of test picture and tone in six segments.
  hls(path.join(root, 'vod'), [...picture('320x180', 12), ...tone(12), ...VIDEO, ...AUDIO]);
  // Master playlist: two video renditions, separate audio and a subtitle track.
  const master = path.join(root, 'show');
  hls(path.join(master, 'low'), [...picture('320x180', 10), '-an', ...VIDEO]);
  hls(path.join(master, 'high'), [...picture('640x480', 10), '-an', ...VIDEO]);
  hls(path.join(master, 'audio'), [...tone(10), '-vn', ...AUDIO]);
  fs.mkdirSync(path.join(master, 'subs'), { recursive: true });
  fs.writeFileSync(path.join(master, 'subs', 'sub0.vtt'), 'WEBVTT\n\n00:00:00.500 --> 00:00:04.000\nHello from the fixture\n\n00:00:05.000 --> 00:00:09.000\nSecond cue\n');
  fs.writeFileSync(
    path.join(master, 'subs', 'index.m3u8'),
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:10.000000,\nsub0.vtt\n#EXT-X-ENDLIST\n',
  );
  fs.writeFileSync(
    path.join(master, 'master.m3u8'),
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x480,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"',
      'high/index.m3u8',
      '',
    ].join('\n'),
  );
}

function probeMedia(file) {
  const out = execFileSync(TOOLS.ffprobe, ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' });
  const doc = JSON.parse(out);
  return { duration: parseFloat(doc.format.duration), codecs: doc.streams.map((s) => `${s.codec_type}:${s.codec_name}`).sort() };
}

// ---------------------------------------------------------------- main

async function main() {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const userData = path.join(WORK, 'userData');
  const downloads = path.join(WORK, 'downloads');
  const fixtures = path.join(WORK, 'fixtures');
  const cloud = path.join(WORK, 'cloud');
  const history = path.join(WORK, 'history');
  for (const d of [userData, downloads, cloud, history]) fs.mkdirSync(d, { recursive: true });
  buildFixtures(fixtures);

  assert(fs.existsSync(path.join(ROOT, 'out', 'main', 'index.js')), 'The app is not built: run "npm run build" first');
  server = await startTestServer(fixtures);
  const paths = Object.fromEntries(Object.entries(TOOLS).filter(([, p]) => p));
  fs.writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({
      general: { downloadDir: downloads, theme: 'light' },
      // Small files still get several connections, so the segment view has something to show.
      network: { minSplitSize: 256 * 1024, splits: 6 },
      binaries: { paths },
      notifications: { onComplete: false, onFailed: false, onQueueDone: false },
      debug: { logLevel: 'debug' },
    }),
  );

  log(`tools: ${Object.entries(TOOLS).map(([n, p]) => `${n}=${p ? 'yes' : 'NO'}`).join(' ')}`);
  if (PACKAGED) log(`packaged app: ${PACKAGED}`);
  app = await electron.launch({
    executablePath: PACKAGED || require('electron'),
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(SCALE !== 1 ? [`--force-device-scale-factor=${SCALE}`] : []), ...(PACKAGED ? [] : [ROOT])],
    env: { ...process.env, AIO_USER_DATA: userData, ELECTRON_RENDERER_URL: '' },
    // Playwright pins the colour scheme to light by default; the app has to follow its own theme setting.
    colorScheme: null,
  });
  page = await app.firstWindow();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`uncaught: ${e.message}`));
  await page.locator('.nav').waitFor({ timeout: 30_000 });
  const url = server.url;

  await scenario('window, menu and empty state', async () => {
    assertEqual(await page.title(), 'AIO Downloader', 'window title');
    await page.getByText('No downloads yet').waitFor();
    const menu = await app.evaluate(({ Menu }) => {
      const walk = (items) => items.flatMap((i) => [i.label.replace('&', ''), ...(i.submenu ? walk(i.submenu.items) : [])]);
      return walk(Menu.getApplicationMenu()?.items ?? []);
    });
    for (const label of ['File', 'Downloads', 'View', 'Tools', 'Help']) assert(menu.includes(label), `menu "${label}" is missing`);
    for (const re of [/Settings/, /Check for Updates/i, /About/, /Add Links/i, /Import.*cURL/i, /Binary Manager/i, /Scheduler/i]) assert(menu.some((l) => re.test(l)), `menu item ${re} is missing`);
    // Wait for the tool check, so the banner about missing tools is settled in the screenshot.
    await page.waitForFunction(() => window.aioBridge.invoke('binaryStatus', []).then((r) => r.ok && r.value.length > 0));
    await shot('empty-state');
  });

  await scenario('add links and start now', async () => {
    const a = `${url}/file/alpha.bin?size=12000000&seed=11&throttle=500000`;
    const b = `${url}/file/beta.iso?size=3000000&seed=12&throttle=400000`;
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`# two files\n${a}\n${b} | renamed-beta.iso\n`);
    await dialog().getByText('2 links from').waitFor();
    await dialog().getByRole('button', { name: 'Check first link' }).click();
    await dialog().getByText(/HTTP 206 · 11\.44 MB · resumable/).waitFor();
    await shot('add-links-dialog');
    await dialog().getByRole('tab', { name: 'Download options' }).click();
    await shot('add-links-options');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });

    const running = await waitTask('alpha.bin', (t) => t.status === 'running' && t.progress.fraction > 0.15, 'running');
    assert(running.progress.connections > 1, `expected several connections, got ${running.progress.connections}`);
    await row('alpha.bin').click();
    await page.getByRole('tab', { name: 'Segments' }).click();
    await page.locator('.details').getByText(/connection|segment/i).first().waitFor();
    await shot('running-segments');
    await page.getByRole('tab', { name: 'HTTP trace' }).click();
    await page.locator('.details').getByText(/206/).first().waitFor();
    await shot('running-http-trace');
    await page.getByRole('tab', { name: 'Speed' }).click();
    await shot('running-speed');
    await page.getByRole('tab', { name: 'Overview' }).click();

    const alpha = await waitDone('alpha.bin');
    const beta = await waitDone('renamed-beta.iso');
    assertEqual(fileHash(alpha.outputs[0].savedTo), sha256(content(12_000_000, 11)), 'alpha.bin SHA-256');
    assertEqual(fileHash(beta.outputs[0].savedTo), sha256(content(3_000_000, 12)), 'renamed-beta.iso SHA-256');
    assertEqual(path.dirname(alpha.outputs[0].savedTo), downloads, 'download folder');
    await row('alpha.bin').getByText('Completed').waitFor();
    await row('alpha.bin').click();
    await page.getByRole('tab', { name: 'Files' }).click();
    await page.locator('.details').getByText('alpha.bin').first().waitFor();
    await page.locator('.details').getByText('Local path').waitFor();
    await shot('completed-files');
  });

  await scenario('download later: size is checked, nothing starts', async () => {
    await clearList();
    server.reset();
    const link = `${url}/file/later.dat?size=5000000&seed=21`;
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(link);
    await dialog().getByRole('button', { name: 'Download later' }).click();
    await dialog().waitFor({ state: 'detached' });
    const held = await waitTask('later.dat', (t) => t.status === 'held' && t.progress.total === 5_000_000, 'held with a known size');
    assertEqual(held.progress.downloaded, 0, 'bytes downloaded before start');
    await sleep(800);
    assertEqual((await taskByName('later.dat')).status, 'held', 'status after waiting');
    // Only the one-byte probe went out.
    const ranges = server.requests.map((r) => r.headers.range || 'none');
    assert(ranges.every((r) => r === 'bytes=0-0'), `expected only a probe request, saw ${ranges.join(', ')}`);
    await row('later.dat').getByText('4.77 MB').waitFor();
    await shot('download-later-held');

    await row('later.dat').click();
    await toolbar().getByRole('button', { name: 'Start', exact: true }).click();
    const done = await waitDone('later.dat');
    assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(5_000_000, 21)), 'later.dat SHA-256');
  });

  await scenario('pause and resume', async () => {
    await clearList();
    server.reset();
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/file/pausable.bin?size=9000000&seed=31&throttle=300000`);
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    await waitTask('pausable.bin', (t) => t.status === 'running' && t.progress.fraction > 0.2, 'running');
    await row('pausable.bin').click();
    await toolbar().getByRole('button', { name: 'Pause', exact: true }).click();
    const paused = await waitTask('pausable.bin', (t) => t.status === 'paused', 'paused');
    assert(paused.progress.downloaded > 1_000_000 && paused.progress.downloaded < 9_000_000, `unexpected paused position ${paused.progress.downloaded}`);
    await sleep(600);
    assertEqual((await taskByName('pausable.bin')).progress.downloaded, paused.progress.downloaded, 'bytes while paused');
    await shot('paused');
    const before = server.requests.length;
    await toolbar().getByRole('button', { name: 'Start', exact: true }).click();
    const done = await waitDone('pausable.bin');
    assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(9_000_000, 31)), 'pausable.bin SHA-256');
    // The second run continued the open segments instead of starting at byte 0.
    const resumed = server.requests.slice(before).map((r) => String(r.headers.range || ''));
    assert(resumed.length > 0 && resumed.every((r) => /^bytes=\d+-\d*$/.test(r) && r !== 'bytes=0-'), `resume requests: ${resumed.join(', ')}`);
    assert(resumed.some((r) => Number(/bytes=(\d+)/.exec(r)[1]) > 0), 'no request continued in the middle of the file');
  });

  await scenario('multi-part set with discovery is joined', async () => {
    await clearList();
    await openAdd(/Multi-part set/);
    await dialog().getByLabel('Link of any one part').fill(`${url}/parts/bundle.tar.001?total=7000000&parts=5&seed=41`);
    await dialog().getByRole('button', { name: 'Find the last part automatically' }).click();
    await dialog().getByText(/5 parts found · 6\.68 MB/).waitFor();
    assertEqual(await dialog().getByLabel('Last part').inputValue(), '5', 'last part after discovery');
    await shot('multipart-dialog');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const group = await waitDone('bundle.tar');
    assertEqual(group.kind, 'group', 'task kind');
    assertEqual(group.group.childIds.length, 5, 'number of parts');
    assertEqual(fileHash(group.outputs[0].savedTo), sha256(content(7_000_000, 41)), 'joined bundle.tar SHA-256');
    assertEqual(fs.readdirSync(downloads).filter((n) => /bundle\.tar\.\d+$/.test(n)).length, 0, 'part files left in the download folder');
    await row('bundle.tar').locator('.twisty').click();
    await row('bundle.tar.003').waitFor();
    await shot('multipart-completed');
  });

  await scenario('pasted part links are grouped automatically', async () => {
    await clearList();
    const parts = [2, 1, 3].map((n) => `${url}/parts/disk.img.00${n}?total=1500000&parts=3&seed=51`);
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill([...parts, `${url}/file/readme.txt?size=2000&seed=52`].join('\n'));
    await dialog().getByText(/Multi-part set disk\.img: 3 parts, joined by concatenation/).waitFor();
    await shot('add-links-grouped');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const group = await waitDone('disk.img');
    assertEqual(fileHash(group.outputs[0].savedTo), sha256(content(1_500_000, 51)), 'joined disk.img SHA-256');
    await waitDone('readme.txt');
  });

  await scenario('folder listing is scanned, filtered and downloaded with its sub-folders', async () => {
    await clearList();
    await openAdd(/Folder listing/);
    // Without the closing slash: the server redirects to the folder.
    await dialog().getByLabel('Link of the folder').fill(`${url}/pub`);
    await dialog().getByRole('button', { name: 'Scan' }).click();
    await dialog().getByText('7 of 7 files selected').waitFor();
    await dialog().getByText('3 sub-folders read').waitFor();
    // A click next to the dialog must not close it and throw the scan away.
    await page.mouse.click(6, 300);
    await sleep(400);
    assert(await dialog().isVisible(), 'a click outside the dialog closed it');
    await dialog().getByText('7 of 7 files selected').waitFor();
    assertEqual(await dialog().getByLabel('Save into a folder named').inputValue(), 'pub', 'suggested folder name');
    await dialog().getByLabel('Skip files matching').fill('*.png');
    await dialog().getByText('5 of 7 files selected').waitFor();
    await dialog().locator('.listing-row', { hasText: 'main.c' }).locator('input').uncheck();
    await dialog().getByText('4 of 7 files selected').waitFor();
    await dialog().getByLabel('Save into a folder named').fill('mirror');
    await shot('folder-dialog');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const group = await waitDone('mirror');
    assertEqual(group.kind, 'group', 'task kind');
    assertEqual(group.group.type, 'folder', 'group type');
    assertEqual(group.group.childIds.length, 4, 'number of files');
    const saved = (rel) => path.join(downloads, 'mirror', ...rel.split('/'));
    assertEqual(fileHash(saved('disk image.iso')), sha256(content(300_000, 72)), 'disk image.iso SHA-256');
    assertEqual(fileHash(saved('notes & more.txt')), sha256(content(1_500, 73)), 'notes & more.txt SHA-256');
    assertEqual(fileHash(saved('docs/manual.pdf')), sha256(content(40_000, 74)), 'docs/manual.pdf SHA-256');
    assert(fs.existsSync(saved('readme.txt')), 'readme.txt is missing');
    assert(!fs.existsSync(saved('docs/img')), 'the filtered images were downloaded');
    assert(!fs.existsSync(saved('src')), 'the unchecked file was downloaded');
    await row('mirror').locator('.twisty').click();
    await row('manual.pdf').waitFor();
    await shot('folder-completed');

    // A large folder: only the files in progress are in the list, and finished ones leave it.
    await clearList();
    await call('setSettings', { network: { maxConcurrent: 12 } });
    await openAdd(/Folder listing/);
    await dialog().getByLabel('Link of the folder').fill(`${url}/big-520-4/`);
    await dialog().getByRole('button', { name: 'Scan' }).click();
    await dialog().getByText('520 of 520 files selected').waitFor();
    await dialog().getByText(/worked through a few hundred files at a time/).waitFor();
    await shot('folder-dialog-large');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    await row('big-520-4').getByText(/\d+\/520 done/).waitFor();
    let most = 0;
    const big = await waitTask('big-520-4', (t) => {
      most = Math.max(most, t.group.childIds.length);
      return t.status === 'completed' || t.status === 'failed';
    }, 'completed', 180_000);
    assertEqual(big.status, 'completed', 'large folder status');
    assert(most <= 200, `${most} files of the large folder were in the list at once`);
    assertEqual(big.group.source.done, 520, 'files counted as done');
    assertEqual((await tasks()).length, 1, 'rows left in the list');
    const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
    assertEqual(count(path.join(downloads, 'big-520-4')), 520, 'files on disk');
    await row('big-520-4').getByText('520/520 done').waitFor();
    await shot('folder-large-completed');
    await call('setSettings', { network: { maxConcurrent: 3 } });

    // A link that is not a folder page is explained instead of added.
    await openAdd(/Folder listing/);
    await dialog().getByLabel('Link of the folder').fill(`${url}/file/plain.bin?size=1000`);
    await dialog().getByRole('button', { name: 'Scan' }).click();
    await dialog().getByText(/is a file .* not a folder page/).waitFor();
    assert(await dialog().getByRole('button', { name: 'Start now' }).isDisabled(), 'Start now should be disabled without files');
    await page.keyboard.press('Escape');
    await dialog().waitFor({ state: 'detached' });
  });

  await scenario('POST with custom headers, cookies and payload', async () => {
    await clearList();
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/echo?case=post | post-result.json`);
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByLabel('Method').selectOption('POST');
    await dialog().getByLabel('Payload type').selectOption('json');
    await dialog().getByLabel('Payload', { exact: true }).fill('{"report":"2026-Q4","rows":[1,2,3]}');
    await dialog().getByRole('button', { name: /Add header/i }).click();
    await dialog().getByPlaceholder('Header name').last().fill('X-Api-Key');
    await dialog().getByPlaceholder('Value').last().fill('secret-123');
    await dialog().getByLabel('Referer').fill('https://portal.example/reports');
    await dialog().getByLabel('Cookies').fill('session=abc; theme=dark');
    await shot('request-tab-post');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('post-result.json');
    const echo = JSON.parse(fs.readFileSync(done.outputs[0].savedTo, 'utf8'));
    assertEqual(echo.method, 'POST', 'method seen by the server');
    assertEqual(echo.body, '{"report":"2026-Q4","rows":[1,2,3]}', 'payload seen by the server');
    assertEqual(echo.headers['content-type'], 'application/json', 'content type');
    assertEqual(echo.headers['x-api-key'], 'secret-123', 'custom header');
    assertEqual(echo.headers.referer, 'https://portal.example/reports', 'referer');
    assertEqual(echo.headers.cookie, 'session=abc; theme=dark', 'cookies');
    await row('post-result.json').click();
    await page.getByRole('tab', { name: 'HTTP trace' }).click();
    await page.locator('.details').getByText('POST').first().waitFor();
    await shot('post-http-trace');
  });

  await scenario('OPTIONS request', async () => {
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/echo?case=options | options-result.json`);
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByLabel('Method').selectOption('OPTIONS');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('options-result.json');
    assertEqual(JSON.parse(fs.readFileSync(done.outputs[0].savedTo, 'utf8')).method, 'OPTIONS', 'method seen by the server');
  });

  await scenario('cURL import', async () => {
    await clearList();
    const command = `curl '${url}/echo?case=curl' -X PUT -H 'Authorization: Bearer tok_42' -H 'Accept: application/json' -b 'sid=xyz; lang=en' --data-raw '{"hello":"world"}' -o curl-result.json`;
    await openAdd(/Import a cURL command/);
    await dialog().getByLabel('Command').fill(command);
    await dialog().getByText('PUT', { exact: true }).waitFor();
    await dialog().getByText('2 cookie(s)').waitFor();
    await shot('curl-import');
    await dialog().getByRole('button', { name: 'Continue' }).click();
    await dialog().getByRole('heading', { name: 'Add links' }).waitFor();
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('curl-result.json');
    const echo = JSON.parse(fs.readFileSync(done.outputs[0].savedTo, 'utf8'));
    assertEqual(echo.method, 'PUT', 'method');
    assertEqual(echo.headers.authorization, 'Bearer tok_42', 'authorization header');
    assertEqual(echo.headers.cookie, 'sid=xyz; lang=en', 'cookies');
    assertEqual(echo.body, '{"hello":"world"}', 'payload');
    // And back: the task can be copied as a cURL command.
    const copied = await call('copyAsCurl', done.id);
    assert(/-X PUT/.test(copied) && copied.includes('/echo?case=curl'), `unexpected cURL export: ${copied}`);
  });

  await scenario('media: HLS stream with yt-dlp and ffmpeg', async () => {
    await clearList();
    await openAdd(/Media: m3u8/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/static/show/master.m3u8`);
    await dialog().getByRole('button', { name: /Analyze/ }).click();
    await dialog().getByText('640x480').first().waitFor({ timeout: 60_000 });
    await dialog().getByText('320x180').first().waitFor();
    await shot('media-dialog-analyzed');
    await dialog().getByRole('tab', { name: /^Subtitles/ }).click();
    await dialog().getByRole('switch', { name: 'Download subtitles' }).click();
    await dialog().getByLabel('Languages').fill('en');
    await dialog().getByLabel('Convert to').selectOption('srt');
    await shot('media-dialog-subtitles');
    await dialog().getByRole('tab', { name: 'Request' }).click();
    await dialog().getByRole('button', { name: /Add header/i }).click();
    await dialog().getByPlaceholder('Header name').last().fill('X-Playback-Token');
    await dialog().getByPlaceholder('Value').last().fill('tok-777');
    await dialog().getByRole('tab', { name: 'Advanced' }).click();
    await dialog().getByText(/X-Playback-Token/).first().waitFor();
    await shot('media-dialog-advanced');
    server.reset();
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('master', 120_000);
    const video = done.outputs.find((o) => /\.(mp4|mkv)$/.test(o.savedTo));
    const subs = done.outputs.find((o) => /\.srt$/.test(o.savedTo));
    assert(video, `no video file among ${done.outputs.map((o) => o.name).join(', ')}`);
    const info = probeMedia(video.savedTo);
    assert(Math.abs(info.duration - 10) < 1, `duration ${info.duration}`);
    assertEqual(info.codecs.join(','), 'audio:aac,video:h264', 'codecs');
    assert(subs && fs.readFileSync(subs.savedTo, 'utf8').includes('Hello from the fixture'), 'subtitle file missing or empty');
    // The custom header went out with the playlist and with the segments.
    const media = server.requests.filter((r) => r.url.includes('/static/show/'));
    assert(media.length > 5 && media.every((r) => r.headers['x-playback-token'] === 'tok-777'), 'the custom header was not sent with every media request');
    await row('master').click();
    await page.getByRole('tab', { name: 'Log' }).click();
    await shot('media-completed-log');
  }, ['yt-dlp', 'ffmpeg', 'ffprobe']);

  await scenario('media: format and request are edited before the download starts', async () => {
    await clearList();
    await openAdd(/Media: m3u8/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/static/show/master.m3u8?needheader=X-Playback-Token:tok-888`);
    await dialog().getByRole('button', { name: 'Download later' }).click();
    await dialog().waitFor({ state: 'detached' });
    // Without the header the server refuses already the look at the stream.
    const held = await waitTask('master', (t) => t.status === 'held' && !t.probing && !!t.probe, 'checked');
    assert(!held.probe.ok, 'the probe should have been refused without the token header');

    await row('master').click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Edit options/ }).click();
    await dialog().waitFor();
    for (const name of ['Link', /^Request/, /^Format and codecs/, /^Subtitles/, 'Advanced', 'Save / after download']) await dialog().getByRole('tab', { name }).waitFor();
    await dialog().getByRole('tab', { name: /^Format and codecs/ }).click();
    await dialog().getByLabel('Container').selectOption('mkv');
    await shot('edit-dialog-media-format');
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByRole('button', { name: /Add header/i }).click();
    await dialog().getByPlaceholder('Header name').last().fill('X-Playback-Token');
    await dialog().getByPlaceholder('Value').last().fill('tok-888');
    await dialog().getByRole('tab', { name: 'Advanced' }).click();
    await dialog().getByLabel('Output name template').fill('edited show.%(ext)s');
    server.reset();
    await dialog().getByRole('button', { name: 'Save and start' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('master', 120_000);
    const video = done.outputs.find((o) => /\.mkv$/.test(o.savedTo));
    assert(video, `no mkv file among ${done.outputs.map((o) => o.name).join(', ')}`);
    assertEqual(path.basename(video.savedTo), 'edited show.mkv', 'file name from the edited template');
    assert(Math.abs(probeMedia(video.savedTo).duration - 10) < 1, 'duration of the downloaded video');
    const media = server.requests.filter((r) => r.url.includes('/static/show/'));
    assert(media.length > 5 && media.every((r) => r.headers['x-playback-token'] === 'tok-888'), 'the header added in the edit dialog was not sent with every media request');
  }, ['yt-dlp', 'ffmpeg', 'ffprobe']);

  await scenario('media: custom codecs (re-encode) and container', async () => {
    await clearList();
    await openAdd(/Media: m3u8/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/static/vod/index.m3u8`);
    await dialog().getByRole('tab', { name: /Format and codecs/ }).click();
    await dialog().getByLabel('Container').selectOption('mkv');
    await dialog().getByRole('switch', { name: /Re-encode with ffmpeg/ }).click();
    await dialog().getByLabel('Video codec', { exact: true }).selectOption('libx265');
    await dialog().getByLabel('Audio codec', { exact: true }).selectOption('libopus');
    await dialog().getByLabel('Encoder preset').fill('ultrafast');
    await shot('media-dialog-codecs');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('index', 180_000);
    assert(/\.mkv$/.test(done.outputs[0].savedTo), `expected an .mkv file, got ${done.outputs[0].savedTo}`);
    const info = probeMedia(done.outputs[0].savedTo);
    assertEqual(info.codecs.join(','), 'audio:opus,video:hevc', 'codecs after re-encoding');
    assert(Math.abs(info.duration - 12) < 1, `duration ${info.duration}`);
    const stages = Object.fromEntries(done.stages.map((s) => [s.id, s.status]));
    assertEqual(stages.transcode, 'done', 'transcode stage');
  }, ['yt-dlp', 'ffmpeg', 'ffprobe']);

  await scenario('plugins: script encrypts, rclone uploads, spreadsheet logs the keys', async () => {
    await clearList();
    const created = await call('rcloneCreateRemote', { name: 'e2e-cloud', type: 'alias', options: { remote: cloud }, oauth: false });
    assert(created.ok, `rclone remote: ${created.error}`);
    await call('setSettings', {
      plugins: {
        script: {
          enabled: true,
          defaultScriptId: 'enc',
          scripts: [{ id: 'enc', name: 'Encrypt (AES-256-GCM)', mode: 'js', target: path.join(ROOT, 'examples', 'scripts', 'encrypt-aes-256-gcm.js'), timeoutSec: 120, params: { obfuscate: 'true', dir: 'vault/{shard}' }, useShell: false }],
        },
        rclone: { enabled: true, defaultDestination: 'remote', defaultRemote: 'e2e-cloud', defaultPath: 'backups/{yyyy}' },
        sheet: { enabled: true, dir: history, xlsx: true, csv: true },
      },
    });
    await gotoPage('Plugins');
    await page.getByText('e2e-cloud').first().waitFor();
    await shot('plugins-page');
    await gotoPage('All downloads');

    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/file/secret-report.pdf?size=2500000&seed=61`);
    await dialog().getByRole('tab', { name: 'Save / after download' }).click();
    assertEqual(await dialog().getByLabel('Destination').inputValue(), 'remote', 'default destination');
    assertEqual(await dialog().getByLabel('Remote', { exact: true }).inputValue(), 'e2e-cloud', 'default remote');
    await shot('add-links-destination');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('secret-report.pdf', 90_000);

    // The upload is the only copy: nothing readable stays in the download folder.
    const out = done.outputs[0];
    assert(out.remote.startsWith(`e2e-cloud:backups/${new Date().getFullYear()}/vault/`), `uploaded to ${out.remote}`);
    assertEqual(out.savedTo, '', 'local copy');
    assertEqual(fs.existsSync(path.join(downloads, 'secret-report.pdf')), false, 'plain file left behind');
    assertEqual(fs.readdirSync(downloads).filter((n) => n.endsWith('.bin') && /^[0-9a-f]{32}/.test(n)).length, 0, 'encrypted file left in the download folder');
    const uploaded = path.join(cloud, out.remote.slice('e2e-cloud:'.length));
    assert(fs.existsSync(uploaded), `uploaded file not found at ${uploaded}`);
    assert(/^[0-9a-f]{32}\.bin$/.test(path.basename(uploaded)), `file name was not obfuscated: ${path.basename(uploaded)}`);
    assert(/vault[\\/][0-9a-f]{2}$/.test(path.dirname(uploaded)), `nested folders missing: ${uploaded}`);

    // The spreadsheet log has what is needed to get the file back.
    await waitTask('secret-report.pdf', () => fs.existsSync(path.join(history, 'downloads.xlsx')), 'logged', 15_000);
    const rows = fs.readFileSync(path.join(history, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const entry = rows.find((r) => JSON.stringify(r).includes('secret-report.pdf'));
    assert(entry, 'no journal row for the download');
    const meta = out.meta;
    assert(meta && /^[0-9a-f]{64}$/.test(meta.key) && /^[0-9a-f]{24}$/.test(meta.iv) && /^[0-9a-f]{32}$/.test(meta.tag), `encryption details missing: ${JSON.stringify(meta)}`);
    assert(JSON.stringify(entry).includes(meta.key), 'the key is not in the journal');
    const csv = fs.readFileSync(path.join(history, 'downloads.csv'), 'utf8');
    assert(csv.includes(meta.key) && csv.includes(out.remote), 'the CSV log lacks the key or the location');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(meta.key, 'hex'), Buffer.from(meta.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(meta.tag, 'hex'));
    const plain = Buffer.concat([decipher.update(fs.readFileSync(uploaded)), decipher.final()]);
    assertEqual(sha256(plain), sha256(content(2_500_000, 61)), 'decrypted upload SHA-256');

    await row('secret-report.pdf').click();
    await page.getByRole('tab', { name: 'Overview' }).click();
    await shot('plugins-task-overview');
    await page.getByRole('tab', { name: 'Files' }).click();
    await shot('plugins-task-files');
  }, ['rclone']);
  // Later scenarios save locally again, whatever happened above.
  await call('setSettings', { plugins: { rclone: { defaultDestination: 'local' }, script: { defaultScriptId: '' } } }).catch(() => {});

  await scenario('aria2c engine', async () => {
    await clearList();
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/file/via-aria2.bin?size=4000000&seed=71`);
    await dialog().getByRole('tab', { name: 'Download options' }).click();
    await dialog().getByLabel('Engine').selectOption('aria2');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('via-aria2.bin', 60_000);
    assertEqual(done.engine, 'aria2', 'engine');
    assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(4_000_000, 71)), 'via-aria2.bin SHA-256');
  }, ['aria2c']);

  await scenario('failed download shows its reason and can be retried', async () => {
    await clearList();
    await call('setSettings', { network: { retries: 1, retryDelayMs: 100 } });
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/missing/nothing.bin`);
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const failed = await waitTask('nothing.bin', (t) => t.status === 'failed', 'failed');
    assert(/404/.test(failed.error), `error text: ${failed.error}`);
    await gotoPage('Failed');
    await row('nothing.bin').waitFor();
    await row('nothing.bin').click();
    assert(/404/.test(await row('nothing.bin').innerText()), 'the row should say why the download failed');
    await page.locator('.main').getByRole('tab', { name: 'Overview' }).click();
    await shot('failed-download');
    await toolbar().getByRole('button', { name: 'Retry' }).click();
    const again = await waitTask('nothing.bin', (t) => t.status === 'failed' && t.attempts > failed.attempts, 'failed after the retry');
    assert(/404/.test(again.error), `error text after the retry: ${again.error}`);
    await gotoPage('All downloads');
    await call('setSettings', { network: { retries: 8, retryDelayMs: 1500 } });
  });

  await scenario('edit a failed download: pasted headers fix it, save and retry', async () => {
    await clearList();
    server.reset();
    await call('setSettings', { network: { retries: 1, retryDelayMs: 100 } });
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/file/members-only.bin?size=600000&seed=71&needheader=X-Token:good`);
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByRole('button', { name: /Add header/i }).click();
    await dialog().getByPlaceholder('Header name').last().fill('X-Token');
    await dialog().getByPlaceholder('Value').last().fill('expired');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    const failed = await waitTask('members-only.bin', (t) => t.status === 'failed', 'failed');
    assert(/403/.test(failed.error), `error text: ${failed.error}`);

    // The options of the failed download open from its context menu, with the reason on top.
    await row('members-only.bin').click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Edit options/ }).click();
    await dialog().waitFor();
    await dialog().getByText(/403/).first().waitFor();
    assert((await dialog().getByLabel('Link', { exact: true }).inputValue()).includes('members-only.bin'), 'the link of the download should be shown');
    await shot('edit-dialog-link');
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    assertEqual(await dialog().getByPlaceholder('Value').first().inputValue(), 'expired', 'header value as it was added');

    // Headers copied with the name on one line and the value on the next.
    const host = new URL(url).host;
    const agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
    await dialog().getByRole('button', { name: /Paste headers/ }).click();
    await dialog().getByLabel('Headers to add').fill(['Accept-Encoding:', 'gzip', 'Connection:', 'Keep-Alive', 'Host:', host, 'User-Agent:', agent, 'X-Token:', 'good'].join('\n'));
    await dialog().getByText(/Found: Accept-Encoding, Connection, Host, User-Agent, X-Token/).waitFor();
    await shot('edit-dialog-paste-headers');
    await dialog().getByRole('button', { name: 'Add 5 headers' }).click();
    const names = await dialog().getByPlaceholder('Header name').evaluateAll((els) => els.map((e) => e.value));
    assertEqual(names.join(', '), 'Accept-Encoding, Connection, Host, User-Agent, X-Token', 'header rows after the paste');
    const values = await dialog().getByPlaceholder('Value').evaluateAll((els) => els.map((e) => e.value));
    assertEqual(values.join(' | '), ['gzip', 'Keep-Alive', host, agent, 'good'].join(' | '), 'header values after the paste');
    await shot('edit-dialog-request');

    server.reset();
    await dialog().getByRole('button', { name: 'Save and retry' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('members-only.bin');
    assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(600_000, 71)), 'members-only.bin SHA-256');
    assert(server.requests.length > 0, 'the retry should have asked the server again');
    for (const r of server.requests) {
      assertEqual(r.headers['x-token'], 'good', 'corrected header');
      assertEqual(r.headers['accept-encoding'], 'gzip', 'pasted Accept-Encoding');
      assertEqual(r.headers['user-agent'], agent, 'pasted User-Agent');
    }
    await call('setSettings', { network: { retries: 8, retryDelayMs: 1500 } });
  });

  await scenario('edit a paused download: new link and name, the data is kept', async () => {
    await clearList();
    server.reset();
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(`${url}/file/expiring-link.bin?size=9000000&seed=72&throttle=300000`);
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    await waitTask('expiring-link.bin', (t) => t.status === 'running' && t.progress.fraction > 0.2, 'running');
    await row('expiring-link.bin').click();
    await toolbar().getByRole('button', { name: 'Pause', exact: true }).click();
    const paused = await waitTask('expiring-link.bin', (t) => t.status === 'paused', 'paused');

    await toolbar().getByRole('button', { name: 'Edit', exact: true }).click();
    await dialog().waitFor();
    await dialog().getByLabel('Link', { exact: true }).fill(`${url}/file/fresh-link.bin?size=9000000&seed=72`);
    await dialog().getByRole('tab', { name: 'Download options' }).click();
    await dialog().getByLabel('File name').fill('renamed after adding.bin');
    // "Name: value" lines pasted straight into a name box become rows of their own.
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByRole('button', { name: /Add header/i }).click();
    await dialog()
      .getByPlaceholder('Header name')
      .last()
      .evaluate((el, text) => {
        const data = new DataTransfer();
        data.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }, 'Referer: https://portal.example/files\r\nX-Session: abc123\r\n');
    await dialog().getByPlaceholder('Header name').nth(1).waitFor();
    const names = await dialog().getByPlaceholder('Header name').evaluateAll((els) => els.map((e) => e.value));
    assertEqual(names.join(', '), 'Referer, X-Session', 'rows after pasting into a name box');
    await dialog().getByText('The data downloaded so far is kept.').waitFor();
    await shot('edit-dialog-paused');

    server.reset();
    await dialog().getByRole('button', { name: 'Save and start' }).click();
    await dialog().waitFor({ state: 'detached' });
    const done = await waitDone('renamed after adding.bin');
    assertEqual(path.basename(done.outputs[0].savedTo), 'renamed after adding.bin', 'file name given in the edit dialog');
    assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(9_000_000, 72)), 'SHA-256 after the link was replaced');
    assert(server.requests.length > 0 && server.requests.every((r) => r.url.includes('fresh-link.bin')), 'only the new link should be asked');
    for (const r of server.requests) {
      assertEqual(r.headers.referer, 'https://portal.example/files', 'pasted Referer');
      assertEqual(r.headers['x-session'], 'abc123', 'pasted X-Session');
    }
    // The download went on from the data of the old link instead of starting at byte 0.
    const ranges = server.requests.map((r) => String(r.headers.range || '')).filter((r) => r !== 'bytes=0-0');
    assert(ranges.length > 0 && ranges.every((r) => /^bytes=\d+-\d+$/.test(r)), `requests after the edit: ${ranges.join(', ')}`);
    assert(!ranges.some((r) => r.startsWith('bytes=0-')), `a request started at byte 0 again: ${ranges.join(', ')}`);
    const lines = (await call('getTaskDetails', done.id)).log.map((l) => l.message);
    assert(lines.some((m) => /options changed: link/.test(m)), 'the task log should record the edit');
    const resumed = lines.filter((m) => /resuming segmented download/.test(m));
    assert(resumed.length > 0, `the engine should have resumed: ${lines.slice(-8).join(' / ')}`);
  });

  await scenario('edit several downloads at once from the menu', async () => {
    await clearList();
    server.reset();
    await call('setSettings', { network: { retries: 1, retryDelayMs: 100 } });
    await openAdd(/Links \(any file\)/);
    await dialog()
      .getByLabel('Links', { exact: true })
      .fill([1, 2, 3].map((i) => `${url}/file/batch-${i}.bin?size=200000&seed=${80 + i}&needcookie=session:fresh`).join('\n'));
    await dialog().getByRole('tab', { name: /^Request/ }).click();
    await dialog().getByLabel('Cookies').fill('session=stale');
    await dialog().getByLabel('Referer').fill('https://portal.example/batch');
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    for (const i of [1, 2, 3]) await waitTask(`batch-${i}.bin`, (t) => t.status === 'failed', 'failed');

    await row('batch-1.bin').click();
    await row('batch-3.bin').click({ modifiers: ['Shift'] });
    await app.evaluate(({ Menu }) => {
      const find = (items, re) => {
        for (const i of items) {
          if (re.test(i.label.replace('&', ''))) return i;
          const hit = i.submenu ? find(i.submenu.items, re) : null;
          if (hit) return hit;
        }
        return null;
      };
      find(Menu.getApplicationMenu().items, /^Edit Options of Selected/).click();
    });
    await dialog().getByText('Edit options of 3 downloads').waitFor();
    assertEqual(await dialog().getByLabel('Cookies').inputValue(), 'session=stale', 'cookies as they were added');
    await dialog().getByLabel('Cookies').fill('session=fresh');
    await shot('edit-dialog-several');
    server.reset();
    await dialog().getByRole('button', { name: 'Save and retry' }).click();
    await dialog().waitFor({ state: 'detached' });
    for (const i of [1, 2, 3]) {
      const done = await waitDone(`batch-${i}.bin`);
      assertEqual(fileHash(done.outputs[0].savedTo), sha256(content(200_000, 80 + i)), `batch-${i}.bin SHA-256`);
      assertEqual(done.request.referer, 'https://portal.example/batch', 'a field that was not edited');
    }
    assert(server.requests.every((r) => r.headers.cookie === 'session=fresh'), 'every request should carry the corrected cookie');
    // A finished download has nothing left to edit.
    await row('batch-2.bin').click();
    await toolbar().locator('button:disabled', { hasText: 'Edit' }).waitFor();
    await row('batch-2.bin').click({ button: 'right' });
    await page.locator('[role="menuitem"][aria-disabled="true"]', { hasText: 'Edit options' }).waitFor();
    await page.keyboard.press('Escape');
    await call('setSettings', { network: { retries: 8, retryDelayMs: 1500 } });
  });

  await scenario('queue with many downloads and the overall progress', async () => {
    await clearList();
    // Large and slow enough that the first three are still running when "Pause all" is pressed.
    const sizeOf = (i) => 6_000_000 + i * 400_000;
    const links = Array.from({ length: 9 }, (_, i) => `${url}/file/queue-${i + 1}.bin?size=${sizeOf(i)}&seed=${80 + i}&throttle=150000`);
    await openAdd(/Links \(any file\)/);
    await dialog().getByLabel('Links', { exact: true }).fill(links.join('\n'));
    await dialog().getByRole('button', { name: 'Start now' }).click();
    await dialog().waitFor({ state: 'detached' });
    await waitTask('queue-1.bin', (t) => t.status === 'running' && t.progress.fraction > 0.1, 'running');
    const all = await tasks();
    assertEqual(all.filter((t) => t.status === 'running').length, 3, 'downloads running at once (limit 3)');
    assert(all.filter((t) => t.status === 'queued').length >= 5, 'other downloads should wait in the queue');
    const stats = await call('getStats');
    assert(stats.running === 3 && stats.speed > 0 && stats.total > 0, `overall statistics: ${JSON.stringify(stats)}`);
    await page.locator('.statusbar').getByText(/\/s/).first().waitFor();
    await shot('queue-running');
    await toolbar().getByRole('button', { name: 'Pause all' }).click();
    let list = await tasks();
    for (const deadline = Date.now() + 30_000; list.some((t) => t.status === 'running') && Date.now() < deadline; list = await tasks()) await sleep(150);
    assertEqual(list.filter((t) => t.status === 'running').length, 0, 'running after Pause all');
    assert(list.filter((t) => t.status === 'paused').length >= 6, `Pause all should pause what was running or waiting: ${list.map((t) => t.status).join(' ')}`);
    await call('setSettings', { network: { maxConcurrent: 9 } });
    await toolbar().getByRole('button', { name: 'Start all' }).click();
    for (let i = 0; i < 9; i++) {
      const t = await waitDone(`queue-${i + 1}.bin`, 90_000);
      assertEqual(fileHash(t.outputs[0].savedTo), sha256(content(sizeOf(i), 80 + i)), `queue-${i + 1}.bin SHA-256`);
    }
    await call('setSettings', { network: { maxConcurrent: 3 } });
    await shot('queue-completed');
  });

  await scenario('every page opens, in light and dark', async () => {
    const pages = ['Browser profiles', 'Site presets', 'Plugins', 'Script tester', 'Scheduler', 'Binary manager', 'Settings', 'Debug console', 'Help'];
    for (const theme of ['light', 'dark']) {
      await call('setSettings', { general: { theme } });
      await page.waitForFunction((dark) => window.matchMedia('(prefers-color-scheme: dark)').matches === dark, theme === 'dark');
      await gotoPage('All downloads');
      await sleep(250);
      await shot(`downloads-${theme}`);
      for (const label of pages) {
        await gotoPage(label);
        await page.locator('.nav-item.active', { hasText: label }).waitFor();
        await sleep(350);
        assert((await page.locator('.main').innerText()).trim().length > 40, `page "${label}" is empty`);
        await shot(`${label.toLowerCase().replace(/ /g, '-')}-${theme}`);
      }
    }
    await call('setSettings', { general: { theme: 'light' } });
    for (const tab of ['Network', 'Media', 'Engines', 'Notifications', 'Debug']) {
      await gotoPage('Settings');
      await page.locator('.main').getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
      await sleep(200);
      await shot(`settings-${tab.toLowerCase()}`);
    }
    await gotoPage('All downloads');
  });

  await scenario('help: every guide loads, contents and cross links work', async () => {
    await gotoPage('Help');
    const md = page.locator('.main .md');
    const scroller = page.locator('.main .page');
    for (const [tab, heading] of [
      [/^User guide/, 'User guide'],
      [/^Plugins/, 'Plugins'],
      [/^Scripting guide/, 'Scripting guide'],
      [/^Keyboard shortcuts/, 'Keyboard shortcuts'],
      [/^Troubleshooting/, 'Troubleshooting'],
    ]) {
      await page.locator('.main').getByRole('tab', { name: tab }).click();
      await md.locator('h1', { hasText: heading }).waitFor();
      assert((await md.innerText()).length > 800, `guide "${heading}" is too short`);
    }
    // Every link inside the guides points at a heading or a guide that exists.
    for (const tab of [/^User guide/, /^Plugins/, /^Scripting guide/, /^Keyboard shortcuts/, /^Troubleshooting/]) {
      await page.locator('.main').getByRole('tab', { name: tab }).click();
      await md.locator('h1').waitFor();
      const broken = await md.evaluate((el) => {
        const docs = ['user-guide', 'plugins', 'scripting', 'shortcuts', 'troubleshooting'];
        const bad = [];
        for (const a of el.querySelectorAll('a')) {
          const href = a.getAttribute('href') || '';
          if (/^https?:/.test(href)) continue;
          if (href.startsWith('#')) {
            if (!el.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)) bad.push(href);
          } else {
            const m = /^([\w-]+)\.md(?:#.*)?$/.exec(href);
            if (!m || !docs.includes(m[1])) bad.push(href);
          }
        }
        return bad;
      });
      assertEqual(broken.join(', '), '', 'links without a target');
    }
    await page.locator('.main').getByRole('tab', { name: /^User guide/ }).click();
    await md.locator('h1', { hasText: 'User guide' }).waitFor();
    await md.locator('a', { hasText: 'Multi-part sets' }).first().click();
    await page.waitForFunction(() => document.querySelector('.main .page').scrollTop > 400);
    await sleep(500);
    await shot('help-anchor');
    // A link into another guide opens that guide at the heading.
    await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
    await md.locator('a[href="plugins.md"]').first().click();
    await md.locator('h1', { hasText: 'Plugins' }).waitFor();
    await md.locator('a[href="scripting.md"]').first().click();
    await md.locator('h1', { hasText: 'Scripting guide' }).waitFor();
    await md.locator('a[href="plugins.md#spreadsheet-log"]').first().click();
    await md.locator('h1', { hasText: 'Plugins' }).waitFor();
    await page.waitForFunction(() => document.querySelector('.main .page').scrollTop > 400);
    await shot('help-cross-link');
    await gotoPage('All downloads');
  });

  await scenario('smallest window: toolbars and status bar stay inside the window', async () => {
    const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize());
    const resize = (w, h) => app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setSize(width, height), [w, h]);
    try {
      await resize(980, 640);
      await page.waitForFunction(() => window.innerWidth <= 1000);
      for (const label of ['All downloads', 'Plugins', 'Settings', 'Debug console', 'Help']) {
        await gotoPage(label);
        await sleep(300);
        const outside = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          const bad = [];
          for (const el of document.querySelectorAll('.toolbar > *, .statusbar > *, .nav-item, .main h1, .thead > .cell')) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && (r.right > width + 1 || r.left < -1)) bad.push((el.textContent || '').trim().slice(0, 30) || el.className);
          }
          if (document.documentElement.scrollWidth > width + 1) bad.push('the page scrolls sideways');
          for (const el of document.querySelectorAll('.nav-item .ellipsis')) {
            if (el.scrollWidth > el.clientWidth + 1) bad.push(`navigation label "${el.textContent}" is cut off`);
          }
          // The download list drops columns in a narrow window; the name must stay readable.
          const name = document.querySelector('.thead > .cell.name');
          if (name && name.getBoundingClientRect().width < 200) bad.push(`name column only ${Math.round(name.getBoundingClientRect().width)} px wide`);
          return bad;
        });
        assertEqual(outside.join(' | '), '', `outside the window on "${label}"`);
        await shot(`small-${label.toLowerCase().replace(/ /g, '-')}`);
      }
      // The tallest dialog (edit options with an error on top) must keep its buttons reachable.
      await gotoPage('All downloads');
      await call('setSettings', { network: { retries: 1, retryDelayMs: 100 } });
      await call('addTasks', [{ kind: 'file', url: `${url}/missing/small-window.bin` }], { start: true });
      await waitTask('small-window.bin', (t) => t.status === 'failed', 'failed');
      await page.getByPlaceholder('Filter by name or link').fill('small-window');
      await row('small-window.bin').click();
      await toolbar().getByRole('button', { name: 'Edit', exact: true }).click();
      await dialog().waitFor();
      await dialog().getByRole('tab', { name: /^Request/ }).click();
      await dialog().getByRole('button', { name: /Paste headers/ }).click();
      await dialog().getByLabel('Headers to add').waitFor();
      await sleep(300);
      const box = await page.evaluate(() => {
        const r = document.querySelector('[role="dialog"]').getBoundingClientRect();
        const save = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Save and retry').getBoundingClientRect();
        const foot = document.querySelector('[role="dialog"] .edit-foot').getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, saveBottom: save.bottom, saveTop: save.top, footBottom: foot.bottom, w: window.innerWidth, h: window.innerHeight };
      });
      assert(box.footBottom <= box.saveTop + 1, `the restart option is hidden behind the buttons or scrolled away: ${JSON.stringify(box)}`);
      assert(box.top >= 0 && box.bottom <= box.h + 1 && box.left >= 0 && box.right <= box.w + 1, `the edit dialog leaves the window: ${JSON.stringify(box)}`);
      assert(box.saveBottom <= box.h, `the buttons of the edit dialog are below the window: ${JSON.stringify(box)}`);
      await shot('small-edit-dialog');
      await page.keyboard.press('Escape');
      await dialog().waitFor({ state: 'detached' });
      await page.getByPlaceholder('Filter by name or link').fill('');
      await call('removeTasks', [(await taskByName('small-window.bin')).id], false);
      await call('setSettings', { network: { retries: 8, retryDelayMs: 1500 } });
    } finally {
      await resize(size[0], size[1]);
      await page.waitForFunction((w) => window.innerWidth >= w - 20, size[0]);
      await gotoPage('All downloads');
    }
  });

  await scenario('settings are saved and survive a restart of the store', async () => {
    await gotoPage('Settings');
    await page.locator('.main').getByRole('tab', { name: /^Network/ }).click();
    const field = page.locator('.main').getByLabel(/Simultaneous downloads|Concurrent downloads/i).first();
    await field.fill('5');
    await field.blur();
    await page.waitForFunction(() => window.aioBridge.invoke('getSettings', []).then((r) => r.value.network.maxConcurrent === 5));
    const stored = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    assertEqual(stored.network.maxConcurrent, 5, 'value in settings.json');
    await call('setSettings', { network: { maxConcurrent: 3 } });
    await gotoPage('All downloads');
  });

  await scenario('about and update dialogs', async () => {
    await app.evaluate(({ Menu }) => {
      const find = (items, re) => {
        for (const i of items) {
          if (re.test(i.label.replace('&', ''))) return i;
          const hit = i.submenu ? find(i.submenu.items, re) : null;
          if (hit) return hit;
        }
        return null;
      };
      find(Menu.getApplicationMenu().items, /^About/).click();
    });
    await dialog().getByText(/Electron/).first().waitFor();
    await shot('about-dialog');
    await page.keyboard.press('Escape');
    await dialog().waitFor({ state: 'detached' });
  });

  await scenario('no errors in the renderer console', async () => {
    assert(consoleErrors.length === 0, `${consoleErrors.length} console error(s):\n  ${consoleErrors.slice(0, 8).join('\n  ')}`);
  });
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  log(`\nThe run stopped early: ${err.stack || err}`);
} finally {
  if (app) await Promise.race([app.close(), sleep(8000)]).catch(() => {});
  if (server) await server.close().catch(() => {});
}

const passed = results.filter((r) => r.status === 'passed').length;
const bad = results.filter((r) => r.status === 'failed');
const skipped = results.filter((r) => r.status === 'skipped');
log(`\n${passed} passed, ${bad.length} failed, ${skipped.length} skipped. Screenshots: ${path.relative(ROOT, SHOTS)}`);
fs.writeFileSync(path.join(SHOTS, 'results.json'), JSON.stringify(results, null, 2));
if (!process.env.E2E_KEEP && !bad.length && !failed) fs.rmSync(WORK, { recursive: true, force: true });
process.exit(bad.length || failed ? 1 : 0);
