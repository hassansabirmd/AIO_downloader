# Scripting guide

A user script is your own code that AIO Downloader calls for a download. It can rename a
download before it starts, add request headers, skip it, and after the download it can
encrypt, convert, rename or re-arrange the finished files before they are saved or uploaded.
Whatever the script reports as metadata (encryption keys, for example) is stored with the
download and written to the [spreadsheet log](plugins.md#spreadsheet-log).

- [How a script is called](#how-a-script-is-called)
- [Setting one up](#setting-one-up)
- [JavaScript scripts](#javascript-scripts)
- [Command scripts (any language)](#command-scripts-any-language)
- [The request](#the-request)
- [Hook: beforeDownload](#hook-beforedownload)
- [Hook: transform](#hook-transform)
- [Metadata and the spreadsheet log](#metadata-and-the-spreadsheet-log)
- [Errors, timeouts, cancelling](#errors-timeouts-cancelling)
- [Testing](#testing)
- [Examples shipped with the app](#examples-shipped-with-the-app)
- [Rules and limits](#rules-and-limits)

## How a script is called

A script has up to two **hooks**. Both are optional.

| Hook | When | What it can do |
|---|---|---|
| `beforeDownload` | Once per download, before the first request | Set the file name, add sub-folders, add request headers, attach metadata, skip the download |
| `transform` | After download, joining, checksum, extraction and re-encoding; before saving / uploading | Replace the files (encrypt, convert, split), rename them, put them into nested folders, attach metadata |

Position of the two hooks in the pipeline of a download:

```
probe → [beforeDownload] → download → join parts → verify → extract → transcode
      → [transform] → save / upload → spreadsheet log
```

Every hook call starts **one new process**. The app writes one JSON document (the
*request*) to the standard input of that process, reads JSON lines from its standard
output, and waits for it to exit. There is no long-running script host and no state between
calls; if you need state, keep it in a file of your own.

Two kinds of script share this protocol:

- **JavaScript**: a `.js` file exporting the hooks. The app runs it with its own built-in
  Node.js runtime, so nothing has to be installed.
- **Command**: any command line (Python, PowerShell, a compiled program, a batch file).

## Setting one up

1. Open **Plugins** and switch on **User scripts**.
2. Press **Add script**. Give it a name, choose the type, and select the file (JavaScript) or
   type the command line (command).
3. Optional: add **parameters** (name/value pairs). They reach the script as
   `ctx.params` / `request.params`, always as strings.
4. Optional: mark one script as the **default**. New downloads use the default script
   unless you choose another one, or *None*, in the add dialog (tab *Save / after download*)
   or in a [site preset](user-guide.md#site-presets).
5. Try it in the **Script tester** before using it on real downloads.

If a download refers to a script that has since been deleted, the download **fails**
instead of silently saving or uploading unprocessed files.

## JavaScript scripts

A CommonJS module (an ES module works too). Export one or both hooks; each receives a
context object `ctx` and may be `async`.

```js
'use strict';
const path = require('node:path');

// Called before the download starts.
exports.beforeDownload = async (ctx) => {
  const host = new URL(ctx.task.url).hostname;
  return {
    dir: host,                                  // extra sub-folder
    headers: { 'X-Requested-With': 'aio' },     // extra request headers
    meta: { source: host },                     // stored with the download
  };
};

// Called with the finished files.
exports.transform = async (ctx) => {
  ctx.log(`received ${ctx.files.length} file(s)`);
  return {
    files: ctx.files.map((f) => ({
      path: f.path,                             // unchanged file …
      name: f.name.toLowerCase(),               // … stored under a new name
      dir: path.posix.join('sorted', f.dir),    // … in a nested folder
    })),
  };
};
```

`ctx` is the [request](#the-request) plus three helpers:

| Helper | Purpose |
|---|---|
| `ctx.log(message, level?)` | Writes a line to the log of the download. `level`: `trace`, `debug`, `info` (default), `warn`, `error`. |
| `ctx.progress(fraction, message?)` | Progress of the *Script* stage, `0` … `1`. A negative value shows an indeterminate bar. |
| `ctx.tmpPath(name)` | Absolute path for a new file inside the work folder; parent folders are created. `name` may contain sub-folders but cannot leave the work folder. |

`console.log`, `console.warn`, `console.error` and anything else written to standard output
are turned into log lines, so stray prints cannot break the protocol. The return value of
the hook is the result; returning nothing means "no change".

All built-in Node.js modules are available (`node:crypto`, `node:fs`, `node:zlib`,
`node:child_process` …). Packages from npm work if they are installed next to the script
(`npm install` in the script's folder), because `require` resolves from the script's own
location.

## Command scripts (any language)

The command line is started with the work folder as the current directory.
Unless *Run through the system shell* is switched on, it is split into program and
arguments and started directly (quote paths that contain spaces). Switch the shell on for
pipes, `&&` and `.bat` / `.cmd` files.

Typical command lines:

```
py -3 "C:\scripts\encrypt.py"
pwsh -NoProfile -File "C:\scripts\encrypt.ps1"
"C:\tools\my-transformer.exe" --fast
```

**Input**: one line of UTF-8 JSON on standard input, then end of input. The environment
variables `AIO_HOOK` (`beforeDownload` or `transform`) and `AIO_WORK_DIR` are set as a
convenience. For Python, `PYTHONIOENCODING=utf-8` is set unless you defined it yourself.

**Output**: UTF-8 lines on standard output. A line that is a JSON object with a known
`type` is a protocol message; every other line is taken as an `info` log line. Lines on
standard error are logged as warnings.

| Message | Meaning |
|---|---|
| `{"type":"log","level":"info","message":"…"}` | Log line. `level` as above. |
| `{"type":"progress","value":0.42,"message":"…"}` | Progress `0` … `1`; `-1` = indeterminate. |
| `{"type":"error","message":"…"}` | Error text shown for the failed download. Exit with a non-zero code afterwards. |
| `{"type":"result", …}` | The result. Required exactly once, as the last message. Its other fields are those described for each hook below. |

Exit code `0` means success. A script that does not implement the hook it was called for
should print `{"type":"result"}` and exit with `0`.

Minimal Python script that implements `transform` and leaves the files unchanged:

```python
import json, sys

request = json.loads(sys.stdin.readline())

def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()

if request["hook"] == "transform":
    for f in request["files"]:
        send({"type": "log", "level": "info", "message": f"saw {f['name']} ({f['size']} bytes)"})

send({"type": "result"})
```

Flush after every line; progress that stays in a buffer until the script exits is of no use.

## The request

The same document for both kinds of script and both hooks.

```json
{
  "protocol": 1,
  "hook": "transform",
  "task": {
    "id": "t_m3k2x9a1",
    "url": "https://cdn.example.com/files/report.pdf",
    "kind": "file",
    "engine": "http",
    "name": "report.pdf",
    "addedAt": 1764892800000,
    "meta": {},
    "group": null,
    "media": null,
    "request": { "method": "GET", "referer": "", "userAgent": "Mozilla/5.0 …" }
  },
  "files": [
    {
      "path": "D:\\Downloads\\.aio-incomplete\\t_m3k2x9a1\\report.pdf",
      "name": "report.pdf",
      "dir": "",
      "size": 482113,
      "hashes": { "sha256": "9f2c…" }
    }
  ],
  "destination": {
    "mode": "both",
    "localDir": "D:\\Downloads",
    "subDir": "",
    "remote": "gdrive",
    "remotePath": "backups/2026"
  },
  "workDir": "D:\\Downloads\\.aio-incomplete\\t_m3k2x9a1\\.aio-script",
  "params": { "obfuscate": "true" },
  "app": { "name": "AIO Downloader", "version": "0.1.0" }
}
```

| Field | Description |
|---|---|
| `protocol` | Version of this contract, currently `1`. It changes only for incompatible changes; new fields may be added without a new number, so ignore fields you do not know. |
| `hook` | `beforeDownload` or `transform`. |
| `task.id` | Internal id of the download. Stable across restarts. |
| `task.url` | The link as it was added. |
| `task.kind` | `file` or `media`. |
| `task.engine` | `http`, `aria2` or `ytdlp`. |
| `task.name` | Current display name. Before the download this is a guess from the link or the server; afterwards it is the real name. |
| `task.addedAt` | When the download was added, in milliseconds since 1970-01-01 UTC. |
| `task.meta` | Metadata collected so far, including what `beforeDownload` returned. |
| `task.group` | `null`, or `{ "type": "multipart" \| "playlist" \| "folder", "index", "count", "name" }` for a member of a multi-part set, a playlist or a folder listing. `index` is the 0-based position, `count` is `0` when unknown. |
| `task.media` | `null` for file downloads, `{ "title": "…" }` for media. |
| `task.request` | Method, referer and effective User-Agent of the download. Cookies and other headers are not passed on. |
| `files` | The finished files (empty for `beforeDownload`). `path` is absolute. `name` and `dir` say how the file will be stored: `dir` is a relative folder below the destination, with `/` as separator and `""` for none. `size` is in bytes. `hashes` holds what has been computed so far (`md5`, `sha1`, `sha256`, `sha512`). |
| `destination` | Where the result will go: `mode` is `local`, `remote` or `both`; `localDir` + `subDir` is the local folder; `remote` + `remotePath` is the cloud target with placeholders already replaced. |
| `workDir` | A scratch folder for this download. It exists, it is the current directory of the process, and it is deleted when the download has finished. |
| `params` | The parameters defined for the script, all strings. |
| `app` | Name and version of the calling app. |

## Hook: beforeDownload

Called once, before the first request of a download (it is not repeated when a paused
download is resumed). `files` is empty.

Result, every field optional:

| Field | Type | Effect |
|---|---|---|
| `name` | string | File name to save as. Invalid characters are replaced. |
| `dir` | string | Relative sub-folder, appended to the sub-folder of the download. Nested folders with `/`. |
| `headers` | object | Request headers to add or replace, name → value. |
| `meta` | object | Merged into the metadata of the download. |
| `skip` | boolean | `true` cancels the download; it is listed as failed with "Skipped by script". |
| `reason` | string | Text shown with `skip`. |

For the individual parts of a multi-part set, `name` and `dir` are ignored: the parts must
keep their names to be joined, and the joined file is handed to `transform` afterwards.
For media downloads, `name` replaces the output name template; the extension follows from
the container yt-dlp writes (`name: "Lecture 3"` becomes `Lecture 3.mp4`).

## Hook: transform

Called once per download with all of its finished files: one for a plain download, the
joined file for a multi-part set, the extracted files when auto-extract is on, video plus
separate subtitle files for media.

Result, every field optional:

| Field | Type | Effect |
|---|---|---|
| `files` | array | The new list of files. Omit it to keep the files as they are. |
| `files[].path` | string | Required. One of the input paths, or a new file inside `workDir`. Relative paths are resolved against `workDir`. |
| `files[].name` | string | Name to store the file under. Default: unchanged for an input file, the file's own name for a new file. |
| `files[].dir` | string | Relative folder below the destination; nested folders with `/`. Default: the folder of the source file. |
| `files[].source` | string | For a new file: path of the input it was made from. Keeps the *Original name* column of the log right when a download has several files. |
| `files[].meta` | object | Metadata of this file (keys, IV, original name …). |
| `deleteInputs` | boolean | `true`: input files that are not in `files` are deleted. Set it when the inputs are replaced, e.g. after encrypting. |
| `meta` | object | Metadata of the whole download. |

What happens to the list:

- Only files in the list are saved and/or uploaded. An empty list stores nothing.
- A new file must lie inside `workDir`. Anything else is rejected, because the next stage
  moves every listed file to its destination. Write with `ctx.tmpPath()` or below
  `request.workDir`.
- Every listed path must exist and be a regular file, and no path may appear twice.
- `name` and `dir` are cleaned: characters that Windows does not allow are replaced, and
  `..` or absolute paths in `dir` are removed. A script cannot place files outside the
  destination.
- An input that is neither listed nor deleted simply stays in the work folder and is removed
  with it.
- The same `name` + `dir` rules apply to the upload: a file with `dir: "vault/3f"` and name
  `a1b2.bin` goes to `<remote>:<remote path>/vault/3f/a1b2.bin`.

Encrypting every file with AES-256-GCM, complete:

```js
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');

exports.transform = async (ctx) => {
  const files = [];
  for (const [i, file] of ctx.files.entries()) {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const output = ctx.tmpPath(`${i}/${file.name}.enc`);
    await pipeline(fs.createReadStream(file.path), cipher, fs.createWriteStream(output));
    files.push({
      path: output,
      name: `${file.name}.enc`,
      dir: file.dir,
      source: file.path,
      meta: {
        algorithm: 'aes-256-gcm',
        key: key.toString('hex'),
        iv: iv.toString('hex'),
        tag: cipher.getAuthTag().toString('hex'),
        originalName: file.name,
      },
    });
    ctx.progress((i + 1) / ctx.files.length, `Encrypted ${file.name}`);
  }
  return { files, deleteInputs: true };
};
```

## Metadata and the spreadsheet log

`meta` objects are free-form JSON. They are kept with the download (visible in the *Files*
tab of the details panel) and written to the spreadsheet log, one row per stored file. The
row combines the metadata of the download with the metadata of that file; the file wins
when both define the same key.

These keys get their own columns. Matching ignores case and punctuation, so `authTag`,
`auth_tag` and `AuthTag` are the same key.

| Key in `meta` | Column |
|---|---|
| `algorithm` or `algo` | Encryption |
| `key` | Key |
| `iv` or `nonce` | IV / nonce |
| `tag` or `authTag` | Auth tag |
| `salt` | Salt |
| `password` or `passphrase` | Password |

Everything else goes into the column *Other meta (JSON)*.

Keys are written **in plain text**; anyone who can read the log can decrypt the files. If
you switch off *Include encryption keys* in the spreadsheet settings, these columns and
every other metadata value whose name looks like a secret (`key`, `secret`, `pass`,
`token`, `nonce`, `salt`, `credential`, `iv`, `…tag`) are written as `(hidden)`. That applies
to the internal journal as well, so they cannot be recovered from the app later. Store the
keys somewhere yourself in that case.

## Errors, timeouts, cancelling

- **Failing on purpose**: throw an error (JavaScript) or exit with a non-zero code
  (command). The download is marked as failed with the message of the error, the last
  `error` message, or the last line the script printed. Nothing is saved or uploaded.
  *Retry* runs the hook again without downloading again.
- **Result missing**: exit code `0` without a `result` line is an error.
- **Invalid result**: a wrong type (`files` not an array, a `path` that does not exist …)
  fails the download with a message that names the field.
- **Timeout**: each script has a *Timeout per call* in seconds (`0` = none). When it runs
  out, the process and its child processes are stopped and the download fails. Encrypting
  large files takes time; set the limit generously.
- **Pause or remove** during a hook stops the process the same way. Clean up in `workDir`
  is not needed; the folder is removed with the download.

Everything a script logs appears in the *Log* tab of the download, prefixed with
`script:`, together with the exact command line that was started.

## Testing

**Script tester** (in the navigation, or *Tools → Script Tester*) runs one hook of a script
outside of any download:

- Choose the script and the hook. For `transform`, optionally choose a sample file; a copy
  of it is handed to the script, the original is never touched. Without one, a small file
  with random content is generated.
- The result panel shows the command line, exit code, duration, the returned result and
  every log line, and reports the same validation errors a real download would.

A JavaScript script can also be driven by hand with Node.js and the runner that ships with
the app (`resources\resources\script-runner.cjs` in the installation folder). In a Command
Prompt:

```
echo {"protocol":1,"hook":"beforeDownload","task":{"url":"https://example.com/a.zip","name":"a.zip","kind":"file"},"files":[],"params":{},"workDir":"."} | node script-runner.cjs my-script.js
```

## Examples shipped with the app

On the Plugins page, **Add example** copies one of the encryption scripts into the `scripts`
folder of the app's data folder and adds it to the list, ready to use and to edit.

All examples are in `resources\examples\scripts` inside the installation folder, and in
`examples/scripts` of the source repository. They are complete and commented:

| File | Type | What it does |
|---|---|---|
| `encrypt-aes-256-gcm.js` | JavaScript | Encrypts every file with its own random key (AES-256-GCM, streaming, any size). Parameters: `obfuscate` (`true` = random file names, original name kept in the metadata), `suffix` (default `.enc`), `dir` (folder template with `{yyyy}` `{mm}` `{dd}` `{host}` `{kind}` `{task}` `{shard}`). |
| `encrypt_aes_256_gcm.py` | Command (Python 3) | The same in Python with only the standard library; AES comes from the OpenSSL library that ships with Python. Can also decrypt: `--decrypt <in> <out> <key> <iv> <tag>`. |
| `encrypt-aes-256-gcm.ps1` | Command (PowerShell 7) | The same with .NET `AesGcm`. Encrypts in memory, so it refuses files of 1 GiB and more. |
| `decrypt-aes-256-gcm.js` | Stand-alone tool | Decrypts a file from any of the three: `node decrypt-aes-256-gcm.js --in <encrypted> --out <plain> --key <hex> --iv <hex> --tag <hex>`. The output appears only after the authentication tag has been verified. |
| `rename-nested.js` | JavaScript | No encryption: sorts downloads into `<host>/<type>/` folders, optional month folder, tidy names. Uses both hooks. |

All three encryption scripts write the same format: the output file is the ciphertext only,
with the same size as the original; key (64 hex characters), IV (24) and authentication tag
(32) are returned as metadata. A file encrypted by one can be decrypted by any of the
tools above, or with a few lines in any language that has AES-GCM.

To change one of the files in the installation folder, copy it to a folder of your own
first; an update of the app replaces the installed copies. Scripts added with **Add
example** are your own copies already.

## Rules and limits

- A script runs with **your user rights** and is not sandboxed. Only use scripts you have
  read and trust.
- One process per hook call and per download. Several downloads may run their scripts at
  the same time, so do not rely on shared temporary file names; `workDir` is unique per
  download.
- Parameters are stored in plain text in the app's settings file. A passphrase kept there is
  as safe as that file.
- Cookies, authorization headers and proxy credentials of a download are not passed to
  scripts.
- Standard output belongs to the protocol. In command scripts, write diagnostics to
  standard error or as `log` messages.
- Paths in the request use the separators of the operating system; `dir` values always use
  `/`.
