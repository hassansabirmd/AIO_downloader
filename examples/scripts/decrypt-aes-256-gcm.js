#!/usr/bin/env node
'use strict';

/*
 * Decrypts a file written by the encrypt-aes-256-gcm example scripts
 * (JS, Python and PowerShell variants share the same format: ciphertext only).
 *
 *   node decrypt-aes-256-gcm.js --in <encrypted> --out <plain> --key <key> --iv <iv> --tag <tag> [--force]
 *
 * key, iv and tag are the values of the "Key", "IV / nonce" and "Auth tag" columns of the
 * spreadsheet log (hex; base64 is accepted too). The output is written to "<out>.part" and
 * renamed only after the authentication tag has been verified, so a wrong key or a
 * modified file never leaves a plausible-looking result behind.
 *
 * Exit codes: 0 = decrypted, 1 = failed, 2 = wrong usage.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');

const USAGE = 'Usage: node decrypt-aes-256-gcm.js --in <encrypted> --out <plain> --key <hex> --iv <hex> --tag <hex> [--force]';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (name === 'force' || name === 'help') args[name] = true;
    else if (eq !== -1) args[name] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) args[name] = argv[++i];
    else throw new Error(`Missing value for --${name}`);
  }
  return args;
}

function decode(value, label) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`--${label} is required`);
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) return Buffer.from(text, 'hex');
  const buf = Buffer.from(text, 'base64');
  if (!buf.length) throw new Error(`--${label} is neither hex nor base64`);
  return buf;
}

/** Decrypts `input` into `output`; rejects when the tag does not match. */
async function decryptFile(input, output, key, iv, tag) {
  if (key.length !== 32) throw new Error(`The key must be 32 bytes (got ${key.length})`);
  if (tag.length < 12 || tag.length > 16) throw new Error(`The auth tag must be 12 to 16 bytes (got ${tag.length})`);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: tag.length });
  decipher.setAuthTag(tag);
  const partial = `${output}.part`;
  try {
    await pipeline(fs.createReadStream(input, { highWaterMark: 1024 * 1024 }), decipher, fs.createWriteStream(partial));
    fs.renameSync(partial, output);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    if (/unable to authenticate|auth/i.test(String(err && err.message))) {
      throw new Error('Authentication failed: wrong key, IV or tag, or the file was modified.');
    }
    throw err;
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (args.help || !args.in || !args.out) {
    console.error(USAGE);
    return args.help ? 0 : 2;
  }
  if (fs.existsSync(args.out) && !args.force) {
    console.error(`${args.out} already exists (use --force to overwrite)`);
    return 1;
  }
  try {
    await decryptFile(args.in, args.out, decode(args.key, 'key'), decode(args.iv, 'iv'), decode(args.tag, 'tag'));
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  console.log(`Decrypted ${args.in} → ${args.out}`);
  return 0;
}

module.exports = { decryptFile };

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
