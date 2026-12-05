'use strict';

/*
 * AIO Downloader example script (JS mode): AES-256-GCM encryption.
 *
 * Every finished file is encrypted with its own random 256-bit key and 96-bit IV.
 * The output file holds the ciphertext only (same size as the input). Key, IV and
 * authentication tag are returned as hex strings in `meta`; the app stores them with
 * the task and writes them to the spreadsheet log (Key / IV / Auth tag columns).
 * Without these three values a file cannot be decrypted, so keep that log safe.
 *
 * Parameters (all optional):
 *   obfuscate  "true": replace the file name with 32 random hex characters + ".bin"
 *              and drop the original sub folders (they are kept in meta instead)
 *   suffix     extension appended to the name when not obfuscating (default ".enc")
 *   dir        sub folder template. Placeholders: {yyyy} {mm} {dd} {host} {kind}
 *              {task} (task name) {shard} (two hex characters derived from the output
 *              name, spreads many files over 256 folders).
 *              Example: "vault/{yyyy}-{mm}/{shard}"
 *
 * Decrypt with decrypt-aes-256-gcm.js.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ALGORITHM = 'aes-256-gcm';

function isTrue(value) {
  return /^(1|true|yes|on)$/i.test(String(value === undefined ? '' : value).trim());
}

function render(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (_, key) => (vars[key] === undefined ? '' : String(vars[key])));
}

/** Streams `input` through AES-256-GCM into `output`; memory use does not depend on the file size. */
async function encryptFile(input, output, onBytes) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const meter = new Transform({
    transform(chunk, _encoding, done) {
      onBytes(chunk.length);
      done(null, chunk);
    },
  });
  await pipeline(fs.createReadStream(input, { highWaterMark: 1024 * 1024 }), meter, cipher, fs.createWriteStream(output));
  return { key: key.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

exports.transform = async (ctx) => {
  const params = ctx.params || {};
  const obfuscate = isTrue(params.obfuscate);
  const suffix = params.suffix === undefined ? '.enc' : String(params.suffix);
  const total = ctx.files.reduce((sum, f) => sum + Math.max(0, f.size), 0) || 1;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  let host = '';
  try {
    host = new URL(ctx.task.url).hostname;
  } catch {
    /* not a URL with a host */
  }

  let done = 0;
  let lastReport = 0;
  const files = [];
  for (const [index, file] of ctx.files.entries()) {
    const name = obfuscate ? `${crypto.randomBytes(16).toString('hex')}.bin` : `${file.name}${suffix}`;
    // One folder per input keeps equal names from different sub folders apart.
    const output = ctx.tmpPath(path.join(String(index), name));
    const secrets = await encryptFile(file.path, output, (bytes) => {
      done += bytes;
      if (Date.now() - lastReport < 200) return;
      lastReport = Date.now();
      ctx.progress(done / total, `Encrypting ${file.name}`);
    });

    const extraDir = render(params.dir, {
      yyyy: now.getFullYear(),
      mm: pad(now.getMonth() + 1),
      dd: pad(now.getDate()),
      host,
      kind: ctx.task.kind,
      task: ctx.task.name,
      shard: crypto.createHash('sha256').update(name).digest('hex').slice(0, 2),
    });
    files.push({
      path: output,
      name,
      dir: [extraDir, obfuscate ? '' : file.dir].filter(Boolean).join('/'),
      source: file.path,
      meta: {
        algorithm: ALGORITHM,
        key: secrets.key,
        iv: secrets.iv,
        tag: secrets.tag,
        originalName: file.name,
        originalDir: file.dir,
        originalSize: file.size,
      },
    });
    ctx.log(`encrypted ${file.name} → ${name}`);
  }
  ctx.progress(1, 'Encryption finished');
  // The plain files are removed by the app once the result has been validated.
  return { files, deleteInputs: true };
};
