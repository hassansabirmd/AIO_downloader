# AIO Downloader

A download manager for Windows and Linux (Ubuntu), made for people who want to see and
control what a download does. It downloads **media** (m3u8 / HLS / DASH streams, video pages, playlists) with
yt-dlp and FFmpeg, and **any other file** with its own multi-connection HTTP engine that
exposes the whole request. Finished files can be joined, verified, extracted, passed through
your own script, uploaded to cloud storage and recorded in a spreadsheet.

![Download list with running downloads](docs/images/downloads.png)

## Features

**Media downloads** (yt-dlp + FFmpeg)

- Custom request headers, cookies, Referer and User-Agent for every playlist, key and
  segment request
- Format picker filled from the stream; preferred source codecs, container choice, and
  optional re-encoding to a video / audio codec of your choice (x264, x265, SVT-AV1, VP9,
  NVENC, Quick Sync, AMF; AAC, Opus, MP3, FLAC, AC-3)
- Subtitles: languages, automatic captions, conversion to SRT / WebVTT / ASS, embedding
- Whole playlists or chosen entries, each entry a download of its own inside a group
- Many links at once, typed or from a text file
- Live command preview, extra yt-dlp and FFmpeg arguments

**File downloads**

- Segmented downloads over several connections with resume, retries and speed limits
- Any HTTP method (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS, custom) with JSON, form or
  raw payload
- Custom headers and cookies (header string, cookies.txt, JSON export), proxy (HTTP, SOCKS5);
  a whole set of headers copied from developer tools can be pasted in one go
- **Browser profiles**: log in to a site once in a built-in browser window; downloads reuse
  the saved session, optionally through the browser's own network stack
- Import a request from a **cURL command**; copy any download back out as cURL
- **Multi-part sets** (`.001`, `.zip.1`, `.part1.rar`, `.z01`, `.aa` …): pick a naming
  pattern from a list or write a template / regular expression, find the last part
  automatically, join or extract when all parts are there
- **Folder listings** ("Index of /…" pages): scan a folder of a web server with its
  sub-folders, filter the files by pattern and download them with the folder structure
- Optional aria2 engine for torrents, magnet links, FTP / SFTP and Metalink

**Queue and progress**

- Start now, or *download later*: links are added to the list with their size checked, and
  nothing is transferred until you start them
- **Edit after adding**: change the link, headers, cookies, name, destination and every
  other option of downloads that are already in the list, one or many at once, then retry
  or continue; partial data and finished steps are kept
- Per download: stage pipeline, segment map, per-connection table, speed graph, HTTP trace,
  log, resulting files
- Overall progress, speed and time left for the whole batch, also on the taskbar button
- Scheduler (time windows, scheduled speed limits) and actions when the queue is done
  (run a command, sleep, hibernate, shut down, exit)
- Site presets that apply headers, cookies, profile, proxy, engine, folders and plugins by
  link pattern
- Checksum verification (MD5, SHA-1, SHA-256, SHA-512), archive extraction, desktop
  notifications

**Plugins**

- **Cloud upload** through rclone: Google Drive, OneDrive, Dropbox, Cloudflare R2, S3,
  Backblaze B2, SFTP, WebDAV, FTP and every other rclone backend; upload instead of or in
  addition to saving locally
- **User scripts** in JavaScript or any other language: rename, build nested folders,
  encrypt before saving or uploading. Complete AES-256-GCM examples in JavaScript, Python
  and PowerShell are included
- **Spreadsheet log** (XLSX and CSV): one row per file with link, names, size, times, speed,
  checksums, where it was saved or uploaded, and the encryption keys a script reported

**For debugging**: per-download and global logs with levels, HTTP traces with secret
redaction, the exact command line of every external tool, a debug bundle export, and
Chromium's developer tools.

| | |
|---|---|
| ![Add links dialog](docs/images/add-links.png) | ![Media dialog](docs/images/add-media.png) |
| ![Plugins page](docs/images/plugins.png) | ![Dark theme](docs/images/dark.png) |

## Install

Download from the [Releases](https://github.com/hassansabirmd/AIO_downloader/releases) page.

**Windows** 10 or 11, 64-bit:

- `AIO-Downloader-Setup-<version>.exe`: installer, per user, with update check and
  in-app update.
- `AIO-Downloader-<version>-portable-x64.zip`: extract anywhere and run
  `AIO Downloader.exe`. Settings and data stay in the `data` folder next to it.

The builds are not code-signed, so Windows SmartScreen asks for confirmation on first start
(*More info → Run anyway*).

**Linux**, 64-bit (x86-64). Built and tested for Ubuntu 22.04 and later; other current
distributions work with the AppImage.

- `aio-downloader_<version>_amd64.deb`: package for Ubuntu and Debian, with a menu entry
  and in-app update (asks for your password). Install it with

  ```bash
  sudo apt install ./aio-downloader_<version>_amd64.deb
  ```

  and start *AIO Downloader* from the applications menu or with `aio-downloader`.
  `sudo apt remove aio-downloader` removes it; your settings stay in
  `~/.config/AIO Downloader`.
- `AIO-Downloader-<version>-x86_64.AppImage`: runs without installing. Make it executable
  (*Properties → Allow executing file as program*, or `chmod +x` on the file) and start it.
  It updates itself by replacing the file. Settings stay in `~/.config/AIO Downloader`.

aria2 cannot be downloaded by the app on Linux; the `.deb` installs it with the package
(or `sudo apt install aria2`).

On first start, open **Binary manager** and install the tools you need (yt-dlp, FFmpeg,
aria2, rclone, Deno). They are downloaded from their projects' own release pages and
verified against the published checksums. Plain file downloads work without any of them.

## Documentation

The same guides are available inside the app under **Help**.

- [User guide](docs/user-guide.md)
- [Plugins: cloud upload, scripts, spreadsheet log](docs/plugins.md)
- [Scripting guide](docs/scripting.md): the contract for user scripts
- [Keyboard shortcuts](docs/shortcuts.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Example scripts](examples/scripts)

## Building from source

Requires Node.js 22 or newer.

```bash
npm ci
```

```bash
npm run dev
```

`npm run dev` starts the app with hot reload. Other commands:

| Command | What it does |
|---|---|
| `npm run typecheck` | Type-checks the main process and the UI |
| `npm test` | Unit and integration tests (vitest) |
| `npm run build` | Compiles to `out/` |
| `npm run test:e2e` | Drives the built app with Playwright through the main workflows and writes screenshots to `tests/e2e/screenshots` |
| `npm run dist` | On Windows: builds `release/AIO-Downloader-Setup-<version>.exe` and `release/AIO-Downloader-<version>-portable-x64.zip`, after checking what went into the package (`scripts/check-package.mjs`) |
| `npm run dist:linux` | On Linux: builds `release/AIO-Downloader-<version>-x86_64.AppImage` and `release/aio-downloader_<version>_amd64.deb`, with the same check |

The integration and end-to-end tests run against a local test server and use real tools:
`ffmpeg`, `ffprobe` and (on Linux) `aria2c` must be on `PATH`; yt-dlp and rclone are
downloaded into `tests/.tmp/bin` on first use. On Linux without a display, run the
end-to-end pass as `xvfb-run -a npm run test:e2e`.

### Continuous integration and releases

- `.github/workflows/ci.yml` runs on every push and pull request, on Linux and on Windows:
  type-check, tests, the packages of that system and the end-to-end pass against the
  packaged app. On Windows the tests also install yt-dlp, FFmpeg, aria2, rclone and Deno
  through the Binary manager from their real release pages, the installer is installed
  silently, started and uninstalled, and the portable zip is unpacked and started. On Linux
  the `.deb` is installed with apt and started as a normal user with Chromium's sandbox,
  then removed, and the AppImage is started (`tests/e2e/smoke.mjs`). The builds are attached
  to the run as artifacts.
- `.github/workflows/release.yml` publishes the Windows and Linux files and the update
  metadata as one GitHub release. Installed copies find new versions there.

To release a version, raise `version` in `package.json`, describe the version under a
`## <version>` heading in `CHANGELOG.md` (that section becomes the text of the release) and
push to the default branch. When the CI run of that commit has passed, the release workflow
builds the files, puts the tag `v<version>` on the commit and publishes the release. A
version whose tag exists is left alone, so pushes that do not change the version release
nothing; if CI or the release build fails, the next push that passes CI is released
instead.

A release can still be made by hand: push a tag `v<version>` with git (it must match
`package.json`), or publish a release with a new tag on the GitHub website and the files
are added to it.

## How it is built

Electron, React, TypeScript, Fluent UI. The download core (queue, pipeline, engines,
plugins) does not depend on Electron and is tested on its own.

```
src/shared/     types, IPC contract, parsers (links, cURL, cookies, part patterns)
src/main/
  core/         queue manager and stage pipeline, settings, logger, limiter, scheduler, presets
  engines/      http (segmented), ytdlp, ffmpeg (transcode), aria2
  features/     archive extraction
  binaries/     catalog and installer for the external tools
  plugins/      rclone upload, user scripts, spreadsheet log
  app/          Electron side: IPC handlers, menu, browser profiles, updater
src/preload/    the bridge exposed to the UI
src/renderer/   the UI
resources/      script runner for JavaScript user scripts
examples/       example user scripts
docs/           guides (also shown in the app)
tests/          unit, integration (local HTTP / HLS server), e2e
```

External programs used at runtime, each under its own license:
[yt-dlp](https://github.com/yt-dlp/yt-dlp), [FFmpeg](https://ffmpeg.org),
[aria2](https://aria2.github.io), [rclone](https://rclone.org),
[Deno](https://deno.com) and [7-Zip](https://www.7-zip.org) (bundled through `7zip-bin`).

## License

[MIT](LICENSE). The external programs listed above are not part of this repository and keep
their own licenses.

## Limits

- Streams protected by DRM (Widevine, PlayReady, FairPlay) cannot be downloaded.
- Cloud uploads are staged on disk first; nothing is streamed straight to the cloud.
- Some sign-in pages (Google in particular) refuse embedded browsers; use a cookie export
  for those.
- Encryption keys in the spreadsheet log are stored in plain text by design. Protect the
  log.
- Only download what you have the right to download.
