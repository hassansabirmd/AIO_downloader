// Starts an installed or unpacked build the way a user does, without the test overrides of
// run.mjs, and checks that it finds the files it ships with and keeps its data where it
// should (the folder "data" next to the exe for the portable build).
//
//   node tests/e2e/smoke.mjs <exe> --data <expected data folder> [--shot <png>]
import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : '';
};
const expectedData = option('--data');
const shot = option('--shot');
const exe = path.resolve(args[0] || '');
if (!args[0] || !fs.existsSync(exe)) {
  console.error(`smoke: application not found: ${exe}`);
  process.exit(2);
}

const same = (a, b) => {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};
const problems = [];
const check = (ok, message) => {
  console.log(`${ok ? '✓' : '✗'} ${message}`);
  if (!ok) problems.push(message);
};

const env = { ...process.env, ELECTRON_RENDERER_URL: '' };
delete env.AIO_USER_DATA;
const app = await electron.launch({ executablePath: exe, args: process.platform === 'linux' ? ['--no-sandbox'] : [], env, colorScheme: null });
try {
  const page = await app.firstWindow();
  await page.locator('.nav').waitFor({ timeout: 60_000 });
  const info = await app.evaluate(({ app: a }) => ({
    packaged: a.isPackaged,
    version: a.getVersion(),
    name: a.getName(),
    userData: a.getPath('userData'),
    resources: process.resourcesPath,
  }));
  console.log(`smoke: ${info.name} ${info.version}, data in ${info.userData}`);
  check(info.packaged, 'runs as a packaged application');
  check(info.name === 'AIO Downloader', `application name is "AIO Downloader" (got "${info.name}")`);
  if (expectedData) check(same(info.userData, expectedData), `data folder is ${expectedData} (got ${info.userData})`);
  for (const rel of ['app.asar', 'docs/user-guide.md', 'docs/scripting.md', 'resources/script-runner.cjs', 'examples/scripts', 'app.asar.unpacked/node_modules/7zip-bin']) {
    check(fs.existsSync(path.join(info.resources, rel)), `ships ${rel}`);
  }
  check((await page.title()) === 'AIO Downloader', 'window title');

  // The bundled 7-Zip starts, so files unpacked from the archive of the app are usable.
  const tools = await page.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      const r = await window.aioBridge.invoke('binaryStatus', []);
      const z = r.ok ? r.value.find((s) => s.name === '7z') : null;
      if (z && z.version) return r.value;
      await new Promise((done) => setTimeout(done, 200));
    }
    return [];
  });
  const sevenZip = tools.find((s) => s.name === '7z');
  check(!!sevenZip && sevenZip.found && !!sevenZip.version, `7-Zip is found and answers (${sevenZip ? `${sevenZip.source} ${sevenZip.version}` : 'no status'})`);

  // The guides are read from the installation.
  await page.locator('.nav-item', { hasText: 'Help' }).click();
  await page.waitForFunction(() => (document.querySelector('.main')?.textContent || '').length > 1500, null, { timeout: 30_000 }).catch(() => {});
  const helpLength = await page.evaluate(() => (document.querySelector('.main')?.textContent || '').length);
  check(helpLength > 1500, `the Help page shows the user guide (${helpLength} characters)`);
  if (shot) {
    fs.mkdirSync(path.dirname(path.resolve(shot)), { recursive: true });
    await page.screenshot({ path: path.resolve(shot) });
  }
  await app.close();
  if (expectedData) check(fs.existsSync(expectedData) && fs.readdirSync(expectedData).length > 0, `${expectedData} was created and holds the app's data`);
} catch (err) {
  problems.push(err instanceof Error ? err.message : String(err));
  console.error(`✗ ${problems[problems.length - 1]}`);
  await app.close().catch(() => {});
}
if (problems.length) {
  console.error(`smoke: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log('smoke: ok');
