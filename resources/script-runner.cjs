#!/usr/bin/env node
'use strict';

/*
 * AIO Downloader script runner (JS mode).
 *
 *   node script-runner.cjs <userModule.js>
 *
 * Reads one JSON request from stdin, loads the user module and calls
 * module.exports[request.hook](ctx). Everything written to stdout is one JSON
 * object per line ("log", "progress", "error" and one final "result").
 * Exit code 0 = success, 1 = failure. See docs/scripting.md.
 */

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const { pathToFileURL } = require('node:url');

const rawWrite = process.stdout.write.bind(process.stdout);
// The host may stop reading (abort, timeout); a broken pipe must not turn into a crash loop.
process.stdout.on('error', () => {});
const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error']);
let finished = false;
let request = null;

function emit(message, callback) {
  let line;
  try {
    line = JSON.stringify(message);
  } catch (err) {
    line = JSON.stringify({ type: 'error', message: `Cannot serialize a protocol message: ${err && err.message}` });
  }
  rawWrite(`${line}\n`, callback);
}

function log(message, level) {
  emit({
    type: 'log',
    level: LEVELS.has(level) ? level : 'info',
    message: typeof message === 'string' ? message : util.inspect(message, { depth: 4, breakLength: Infinity }),
  });
}

function progress(fraction, message) {
  const value = Number(fraction);
  emit({
    type: 'progress',
    value: Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : -1,
    message: message === undefined || message === null ? '' : String(message),
  });
}

function tmpPath(name) {
  const base = path.resolve((request && request.workDir) || process.cwd());
  const full = path.resolve(base, String(name === undefined || name === null ? '' : name));
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error(`tmpPath: "${name}" is outside the work folder`);
  }
  fs.mkdirSync(full === base ? base : path.dirname(full), { recursive: true });
  return full;
}

// The protocol owns stdout: anything a script prints becomes a log line instead.
let partial = '';
function flushPartial() {
  if (partial) log(partial, 'info');
  partial = '';
}
process.stdout.write = (chunk, encoding, callback) => {
  const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8');
  partial += text;
  let idx;
  while ((idx = partial.indexOf('\n')) !== -1) {
    const line = partial.slice(0, idx).replace(/\r$/, '');
    partial = partial.slice(idx + 1);
    if (line) log(line, 'info');
  }
  const done = typeof encoding === 'function' ? encoding : callback;
  if (typeof done === 'function') process.nextTick(done);
  return true;
};
console.log = (...args) => log(util.format(...args), 'info');
console.info = console.log;
console.debug = (...args) => log(util.format(...args), 'debug');
console.warn = (...args) => log(util.format(...args), 'warn');
console.error = (...args) => log(util.format(...args), 'error');

function finish(code, message) {
  if (finished) return;
  finished = true;
  flushPartial();
  // Exit only after the last line is flushed; a script may leave timers or sockets open.
  emit(message, () => process.exit(code));
}

function fail(err) {
  const message = err && err.message ? String(err.message) : String(err);
  finish(1, { type: 'error', message, stack: err && err.stack ? String(err.stack) : '' });
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function loadModule(file) {
  try {
    return require(file);
  } catch (err) {
    if (err && (err.code === 'ERR_REQUIRE_ESM' || err.code === 'ERR_REQUIRE_ASYNC_MODULE')) {
      return import(pathToFileURL(file).href);
    }
    throw err;
  }
}

function pickHook(mod, name) {
  if (!mod) return undefined;
  if (typeof mod[name] === 'function') return mod[name];
  if (mod.default && typeof mod.default[name] === 'function') return mod.default[name];
  return undefined;
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node script-runner.cjs <userModule.js>');
  const text = await readStdin();
  try {
    request = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid request on stdin: ${err.message}`);
  }
  if (!request || typeof request !== 'object' || typeof request.hook !== 'string') {
    throw new Error('Invalid request: "hook" is missing');
  }
  const mod = await loadModule(path.resolve(file));
  const hook = pickHook(mod, request.hook);
  if (typeof hook !== 'function') {
    log(`the script has no ${request.hook} hook`, 'debug');
    return {};
  }
  const ctx = Object.assign({}, request, { log, progress, tmpPath });
  const result = await hook(ctx);
  if (result === undefined || result === null) return {};
  if (typeof result !== 'object' || Array.isArray(result)) {
    throw new Error(`${request.hook} must return an object or nothing`);
  }
  return result;
}

process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

main().then((result) => finish(0, Object.assign({}, result, { type: 'result' })), fail);
