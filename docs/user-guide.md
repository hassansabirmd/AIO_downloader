# User guide

AIO Downloader is a download manager for Windows and Linux with two main jobs:

- **Media**: m3u8 / HLS / DASH streams, video pages and playlists, downloaded with yt-dlp
  and FFmpeg.
- **Files**: any other link, downloaded over several connections with full control of the
  request (method, headers, cookies, payload, browser login).

On top of both it can join multi-part files, verify checksums, extract archives, run your
own script on the result, upload it to cloud storage and keep a spreadsheet of everything
it did.

Other guides: [Plugins](plugins.md) · [Scripting](scripting.md) ·
[Keyboard shortcuts](shortcuts.md) · [Troubleshooting](troubleshooting.md)

## Contents

- [First start](#first-start)
- [The main window](#the-main-window)
- [Downloading files](#downloading-files)
- [Downloading media](#downloading-media)
- [Multi-part sets](#multi-part-sets)
- [Folder listings](#folder-listings)
- [Start now or download later](#start-now-or-download-later)
- [Changing a download after it was added](#changing-a-download-after-it-was-added)
- [Progress and details](#progress-and-details)
- [Browser profiles](#browser-profiles)
- [Site presets](#site-presets)
- [After the download](#after-the-download)
- [Scheduler](#scheduler)
- [Settings](#settings)
- [Debugging](#debugging)
- [Updates](#updates)
- [Where things are stored](#where-things-are-stored)

## First start

The app itself is small. The tools that do the heavy lifting are separate open-source
programs, fetched on demand:

| Tool | Needed for | Installed by |
|---|---|---|
| yt-dlp | All media downloads | Binary manager |
| FFmpeg + FFprobe | Merging video and audio, re-encoding, subtitles | Binary manager |
| Deno | YouTube support in yt-dlp | Binary manager |
| aria2 | Torrents, magnet links, FTP/SFTP, Metalink; optional engine for HTTP | Binary manager (Windows); on Linux the `.deb` package or `sudo apt install aria2` |
| rclone | Cloud upload | Binary manager |
| 7-Zip | Extracting archives | Comes with the app |

Open **Binary manager** and press **Install missing tools** (the button says how many are
missing), or use *Download and install* on a single tool. Downloads are checked against the
checksums published by each project. Plain file downloads need none of these tools.

If you already have a tool, the Binary manager finds it on `PATH`, and each tool has a
field *Use this executable instead* for a copy of your own. RAR archives need a full 7-Zip
installation, which is detected automatically: on Windows 7-Zip from 7-zip.org, on Ubuntu
and Debian `sudo apt install 7zip 7zip-rar`.

Then set your **Download folder** in *Settings → General*.

## The main window

- **Menu bar**: File, Edit, Downloads, View, Tools, Help. Everything in the app can be
  reached from here.
- **Navigation** on the left: the download list with its filters (*All downloads*, *Active*,
  *Waiting*, *Completed*, *Failed*), the tools, Settings, Debug console and Help.
- **Toolbar**: the **Add** menu (links, media, multi-part set, folder listing, cURL command), then *Start*,
  *Pause*, stop, retry and remove for the selected downloads, move up / down in the queue,
  *Start all*, *Pause all*, clear completed, a filter box and the details panel switch.
- **Download list**: one row per download. Multi-part sets, playlists and folder listings
  are shown as a group that can be expanded.
- **Details panel** below the list for the selected download. *Ctrl+D* hides it; drag its
  top edge to resize.
- **Status bar**: overall progress of the current batch, total speed, time left, counts of
  running, waiting, finished and failed downloads, and the speed limit switch.

Right-click a row for its menu: start, pause, stop, retry, open the file or its folder,
copy the link, copy as cURL, move in the queue, remove. Several rows can be selected with
*Ctrl* and *Shift*.

## Downloading files

**Add links** (*Ctrl+N*) opens a dialog with four tabs.

### Links

Type or paste links, one per line. The list understands:

```
https://example.com/a.zip
https://example.com/b.bin | my name.bin
# lines starting with # or // are ignored
Text around a link is fine: see https://example.com/c.iso for details
```

- `link | name` (or link, tab, name) sets the file name for that line.
- Links are picked out of any pasted text; repeated links are added once.
- `http`, `https`, `ftp`, `sftp` and `magnet:` links are recognised.
- **Import .txt…** loads a text file with the same rules (*File → Import Links from Text
  File*, *Ctrl+O*, does the same from the menu). **Paste clipboard** appends what is on the
  clipboard.
- **Check first link** sends one small request and shows the answer: status, size, file
  name, whether the server supports resuming and several connections.
- *Detect multi-part sets and join them* groups links such as `file.zip.001`,
  `file.zip.002` into one set (see [Multi-part sets](#multi-part-sets)).

A **site preset** can be chosen at the top; by default presets are matched by link.

### Request

Everything about the HTTP request:

| Field | Notes |
|---|---|
| Method | GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS, or any custom method. |
| Payload | None, JSON, form (URL-encoded) or raw text, with an optional Content-Type override. |
| Headers | Name/value rows; each can be switched off without deleting it. Several headers can be [pasted at once](#pasting-headers). |
| User-Agent, Referer | Shortcuts for the two most common headers. |
| Cookies | A `Cookie:` header value, a Netscape `cookies.txt`, or the JSON export of a browser extension. From the two file formats only the cookies that belong to the host of each link are sent; a plain header value is sent as it is. |
| Browser profile | Use the login of a [browser profile](#browser-profiles). |
| Network stack | *Built-in*: the app's own engine, with the profile's cookies. *Browser session*: the request is made by the embedded Chromium itself, for sites that check more than cookies. |
| Proxy | `http://`, `https://` or `socks5://`, with optional `user:pass@`. |
| Ignore TLS certificate errors | For servers with broken or self-signed certificates. |
| Keep Authorization/Cookie on cross-host redirects | Off by default: credentials are dropped when a redirect leads to another host. |

A download with a method other than GET, or with a payload, uses a single connection,
because such a request cannot be split into ranges.

**Import from cURL** (*Ctrl+Shift+V*) fills all of this from a `curl` command, for example
one copied with *Copy as cURL* in a browser's network panel. Bash, cmd and PowerShell
quoting are understood.

#### Pasting headers

Headers copied from a browser's developer tools, a proxy or an app log do not have to be
typed row by row. Either press **Paste headers…** below the rows (the box opens with the
clipboard text when that already holds headers) or paste straight into any name or value
box. Two layouts are understood, and they may come with blank lines, a request line or
indentation:

```
Accept-Encoding:
gzip
Connection:
Keep-Alive
Host:
example.com
User-Agent:
Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36
```

```
Accept-Encoding: gzip
Referer: https://example.com/page
```

- A header that is already in the list under the same name gets the pasted value, so
  pasting a fresh copy of a request updates the old rows instead of doubling them.
- HTTP/2 pseudo headers (`:authority`, `:method`, `:path`, `:scheme`) are left out.
- `Connection`, `Content-Length`, `Transfer-Encoding`, `Keep-Alive`, `Upgrade`, `Expect`
  and `TE` describe one connection or one request body. The downloader sets them itself
  for every connection, so they stay in the list but are not sent as typed.
- A `Host` header is sent as given. If it names another host than the link (headers
  copied from a different request), the server will usually refuse; the log of the
  download says so, and removing the row fixes it.
- `Accept-Encoding` is sent as given. Should the server then compress the file, the
  download falls back to one connection, because compressed parts cannot be put together.

### Download options

| Field | Notes |
|---|---|
| File name | For a single link. Empty = name from the server or the link. |
| Connections per file | 0 = the value from Settings. |
| Speed limit per file | In addition to the global limit. |
| Engine | *Automatic* picks the built-in engine for http(s) and aria2 for FTP, SFTP, magnet, torrent and Metalink links. |
| Expected checksum | MD5, SHA-1, SHA-256 or SHA-512. The algorithm is detected from the length. A mismatch fails the download. |
| Extract archives after download | zip, 7z, rar, tar, gz and more; optional password, sub-folder, delete the archive afterwards. |

### Save / after download

Folder and sub-folder, destination (local, cloud, both), user script, and whether to record
the download in the spreadsheet log. See [After the download](#after-the-download).

Finish with **Start now** or **Download later**.

## Downloading media

**Add media** (*Ctrl+M*) is for m3u8 links, video pages and playlists. It needs yt-dlp and
FFmpeg.

### Source

Paste one or more links (same rules as above, also from a text file). **Analyze** asks
yt-dlp what is behind the first link and shows the title, the available formats with
resolution, codecs and bitrate, subtitles, and the playlist entries.

*Playlists* decides what happens when a link is a playlist:

- *Only the linked video*
- *Whole playlist*: every entry becomes its own download inside a group.
- *Chosen items*: tick entries after Analyze, or type an item list such as `1-5,8,12-`.

### Format and codecs

- **Quality**: best available, a maximum height (2160p … 360p), audio only, or a custom
  yt-dlp format expression. Clicking a row in the format table selects exactly that format.
- **Container**: automatic, MP4, MKV, WebM, MOV; for audio M4A, MP3, Opus, FLAC, WAV.
- **Preferred source codecs**: which stream to pick when a site offers the same quality in
  several codecs (H.264, H.265, AV1, VP9; AAC, Opus …). Nothing is re-encoded.
- **Re-encode with FFmpeg after download**: converts to the video and audio codec you
  choose. Video: H.264 (x264), H.265 (x265), AV1 (SVT-AV1) and VP9 on the CPU; H.264, H.265
  and AV1 on NVIDIA cards (NVENC); H.264 and H.265 with Intel Quick Sync and AMD AMF; or
  *copy*. Audio: AAC, Opus, MP3, FLAC, AC-3, or *copy*. Quality by CRF/CQ or by bitrate,
  encoder preset, audio bitrate, extra FFmpeg arguments. Re-encoding has its own progress
  stage and takes as long as encoding takes. A hardware encoder only works on a computer
  that has that hardware.

### Subtitles

Languages as a comma-separated list of codes or patterns (`en.*,de`, or `all`), optional
automatically generated subtitles, conversion to SRT, WebVTT or ASS, and embedding into the
video file instead of saving next to it.

### Request

Headers, cookies, User-Agent, Referer, browser profile and proxy, as for files. They are
passed to yt-dlp and reach every playlist, key and segment request. Many m3u8 links only
work with the Referer or a token header of the page they came from.

### Advanced

| Field | Notes |
|---|---|
| Stream downloader | yt-dlp's own HLS/DASH downloader (default), FFmpeg, or aria2. |
| Concurrent fragments | Segments downloaded in parallel. |
| Cookies from an installed browser | Lets yt-dlp read the cookies of Chrome, Edge, Firefox and others directly. |
| Live streams: record from the start | Where the site supports it. |
| Embed metadata and chapters, embed thumbnail | |
| Output name template | yt-dlp template, default `%(title).180B [%(id)s].%(ext)s`. |
| Extra yt-dlp arguments | Anything else yt-dlp accepts. |

The **command preview** at the bottom shows the exact yt-dlp command line that will be run.

Streams protected by DRM (Widevine, PlayReady, FairPlay) cannot be downloaded. Ordinary
AES-128 encrypted HLS is handled.

## Multi-part sets

For files that were split into numbered parts: **Multi-part set** (*Ctrl+Shift+N*).

Two ways to give the links:

- **One example link + number range**: paste the link of any part, choose first and last
  number, and the other links are generated. **Find the last part automatically** asks the
  server part by part until one is missing, and shows how many parts and how many bytes it
  found.
- **I have all part links**: paste them all; they are sorted by part number.

The naming pattern is detected automatically. To pick one by hand, no regular expression is
needed:

| Pattern | Example |
|---|---|
| `file.zip.001, file.zip.002 …` | `archive.7z.001` |
| `file.zip.1, file.zip.2 …` | `backup.zip.1` |
| `file.part1, file.part2 … / file.part01.ext` | `video.part1.mp4` |
| `file.part1.rar, file.part2.rar …` | `movie.part01.rar` |
| `file.rar, file.r00, file.r01 …` | `movie.r00` |
| `file.z01, file.z02 … file.zip` | `photos.z01` |
| `file.aa, file.ab, file.ac …` | `disk.img.aa` |
| `file-1.ext, file_2.ext, file (3).ext` | `video-1.mp4` |

For anything else there are two custom forms:

- **Template**: the full link with `{n}` for the number, `{n:03}` for zero padding to three
  digits, `{a}` for letters (`aa`, `ab` …). Example: `https://host/file.{n:03}`.
- **Regular expression**: matched against the link, with exactly one capture group around
  the part number. Example: `\.vol(\d+)\.bin`.

The dialog shows the resulting list of links and their total size before anything starts.

**After all parts are downloaded**:

- *Join into one file*: the parts are concatenated in order, byte for byte. This is right
  for files cut with `split`, HJSplit, 7-Zip's "split to volumes" of a plain file, and
  similar.
- *Extract multi-volume archive*: for real multi-volume archives (`.part1.rar`, `.z01`,
  `.7z.001`), which are extracted with 7-Zip. An archive password can be given.
- *Automatic* chooses between the two from the pattern. *Do nothing* just downloads.

The set is one group in the list with its own overall progress. The joined file then goes
through checksum, extraction, script and upload like any single download. The part files
are deleted after a successful join unless *Keep the part files after joining* is ticked.

## Folder listings

Many servers show a folder as a plain page of links ("Index of /pub/…"). **Folder
listing** (*Ctrl+Shift+D*) downloads everything in such a folder, with its sub-folders.

1. Paste the link of the folder and press **Scan**. The app reads the page and, with
   *Include sub-folders* on, the folders below it down to the level you set. Only folders
   below the one you gave are entered; the parent folder and links to other places are
   ignored. **Stop** ends a long scan; the files found until then stay listed.
2. The files are listed with their folder and, where the page shows it, their size (the
   server rounds it, so the total is approximate). Narrow the list with the two filters or
   untick single files:
   - *Only files matching*: `*.zip, *.iso` keeps those types only.
   - *Skip files matching*: `*.txt, thumbs/*` leaves out text files and everything in the
     folder `thumbs`.
   - `.zip` means `*.zip`, a plain word means "contains that word". A pattern is compared
     with the file name and with its path below the scanned folder.
3. *Save into a folder named* is the folder created below the destination; it starts as the
   name of the scanned folder. With *Keep the sub-folders of the listing* the files are
   saved in the same folders as on the server, otherwise all in that one folder.
4. **Start now** or **Download later**.

If the folder needs a login, a cookie or a header, set that on the *Request* tab before
scanning: the same request settings are used for reading the pages and for every file.
Connections, speed limit, engine and unpacking of archives are on *Download options*.

The folder is one group in the list. Every file in it is an ordinary download with its own
progress, retry and checksum log, and goes through script and upload on its own. Each file
is saved in the folder it has on the server, below the folder you named.

### Saving the list instead of downloading

**Save list…** writes the selected files to a file and downloads nothing. The file type
decides the form:

| Type | Content | Use |
|---|---|---|
| `.jsonl` | Folder, name, size and link of every file | **Open saved list…** reads it again later, with the folders intact |
| `.csv` | The same as a table | For a spreadsheet |
| `.txt` | The links, one per line | For other tools; opened here, the files lose their folders |

**Open saved list…** in the same dialog loads such a list in place of a scan: filter it,
untick files and start the download as usual. Links in a saved list can expire, like any
link; scan again if they do.

### Very large folders

A server can list hundreds of thousands of files. The scan and the list in the dialog are
kept on disk, so the size does not matter: the dialog shows counts and the first 400 files,
and the filters work on all of them (counting a million files takes a few seconds).

A folder with more than 500 files is worked through **a few hundred files at a time**:

- The group row shows the whole folder (`12,345/1,000,000 done`). Expanded, it shows the
  files that are waiting or running right now.
- A finished file leaves the list; its result stays where it was saved. Failed files stay
  in the list so that they can be retried or edited.
- *Pause* and *Start* on the group row stop and continue the whole folder. Closing the app
  keeps the position; the folder continues from there.
- If 1,000 files have failed, the folder stops taking new files and says so: something is
  wrong with all of them (an expired login, a missing header). Correct it with *Edit
  options* on the group and retry.
- *Edit options* on the group applies to the files in the list and to all that follow.

Folders with up to 500 files stay in the list whole, finished files included.

It works with the folder pages of Apache, nginx, IIS, lighttpd, Caddy, Python's
`http.server` and similar: any page whose links lead to the files and folders directly
below it. It does not work with file hosters that build their lists with scripts in the
browser, and not with FTP. A scan reads the whole folder however large it is. To cap it, set *Most folders one scan
reads* and *Most files one scan lists* under *Settings → Network → Folder listings*
(`0` = no limit, the default); a scan that reaches a limit says that its list is
incomplete.

## Start now or download later

Every add dialog ends with two buttons:

- **Start now** puts the downloads into the queue. As many as *Concurrent downloads*
  allows run at once; the rest wait their turn.
- **Download later** adds them to the list without downloading. Each one is probed with a
  single small request, so the list shows file name, size and whether it can be resumed
  (for media: the title), and the status bar shows the total. Nothing else is
  transferred until you press *Start* or *Start all*.

Which of the two is the highlighted default button is set in *Settings → General*.

Pause and resume work at any time. A paused or interrupted file download continues where
it stopped if the server supports ranges; the app checks with the server's ETag or
modification date that the file has not changed in between. Unfinished downloads survive a
restart of the app, and *Continue unfinished downloads when the app starts* resumes them
automatically.

## Changing a download after it was added

Everything that can be set in the add dialogs can still be changed while a download is in
the list and not finished: the link, the request (method, headers, cookies, payload,
profile, proxy), the download options, the media format, the destination and the plugins.
Typical uses: a download failed because of a wrong header or cookie, a signed link
expired, the file should get another name or go to another folder.

Select one or more downloads and open **Edit options** with any of these:

- right-click → *Edit options…*
- the **Edit** button in the toolbar
- *Downloads → Edit Options of Selected…* or *Ctrl+E*
- the *Edit…* button on the *Options* tab of the details panel

The dialog has the same tabs as the add dialog, with the error message of a failed
download on top. Three buttons close it:

| Button | Effect |
|---|---|
| Save | Stores the changes. A failed, paused or not started download stays as it is until you start it. |
| Save and start / Save and retry | Stores the changes and starts the downloads right away. |
| Cancel | Changes nothing. |

What happens to the work already done:

- **A running download** is stopped for a moment and continues with the new options.
- **Partial data is kept.** A file download continues where it stopped, also after its
  link was replaced, as long as the server still offers the same file (same size and
  ETag or modification date). Otherwise it starts again by itself.
- **Steps that already finished are not repeated.** If the file is downloaded and only
  the checksum, the archive password, the script or the upload failed, correcting that
  option and retrying continues from there without downloading again. A file name given
  now is used when the file is saved.
- **Download again from the beginning** discards the data and repeats every step with
  the new options. Changing the engine (built-in ↔ aria2c) always does this, because
  one engine cannot continue the partial data of the other.
- A changed folder moves the partial data along.

**Several downloads at once.** The dialog shows the values of the first one, and only
what you change is applied to all of them. Changing the headers of twenty failed
downloads leaves each one's link, name, Referer and everything else alone.

**Groups.** Editing a multi-part set applies the request, connections and speed limit to
all its parts, and the checksum, unpacking and destination to the joined file. To replace
the link of a single part, expand the set and edit that part. Editing a playlist or a
folder listing applies to all entries that are not finished yet; a folder that is given
another destination keeps its sub-folders.

A finished download cannot be edited; add its link again instead.

## Progress and details

The list shows for every download: name, status, current stage, progress bar, size, speed,
time left, number of connections and engine.

The details panel has one tab per aspect:

| Tab | Shows |
|---|---|
| Overview | Link, destination, sizes, times, average speed, error message, and the pipeline: every stage (probe, download, join, verify, extract, transcode, script, save / upload, log) with its own state, progress and duration. |
| Segments | For the built-in engine: a map of the file with the parts already written, and a row per connection with its byte range, progress, speed and retry count. |
| Speed | Graph of the download speed over time. |
| HTTP trace | Every request and response: method, URL, status, byte range, timing, redirect chain, request and response headers. |
| Log | The log of this download with a level filter, including the command lines of external tools. |
| Files | The resulting files with size, checksums, local path, remote location and script metadata. |
| Options | The settings the download currently has, with an *Edit…* button to [change them](#changing-a-download-after-it-was-added). |

The status bar and the taskbar button show the progress of the whole batch.

## Browser profiles

Some downloads only work when you are logged in. A browser profile is a private browser
session kept by the app:

1. **Browser profiles → New profile**. Give it a name and, if you like, the address of the
   site's sign-in page.
2. Press **Log in / browse**. A browser window with an address bar opens. Log in as usual;
   the window can be closed afterwards.
3. In an add dialog, choose the profile on the *Request* tab.

Downloads that use the profile send its current cookies and its User-Agent. The session is
saved on disk and reused until you press **Clear data** or delete the profile, so one login
serves many downloads. Profiles are separate from each other and from your normal browser.

If a site also checks the browser itself (TLS fingerprint, challenge pages), set *Network
stack* to *Browser session (Chromium)*: the download is then made by the embedded browser.
That mode is limited to six connections per host.

Some sign-in pages, Google's in particular, refuse embedded browsers. In that case export
the cookies from your normal browser and paste them into the *Cookies* field, or for media
use *Cookies from an installed browser*.

## Site presets

A preset is a set of options that is applied automatically to links of a certain site:
headers, cookies, User-Agent, Referer, browser profile, proxy, engine, connections, speed
limit, folder, destination, user script, and media options.

**Site presets → New preset**: give it a name and a pattern.

- *Wildcard*: `*.example.com` matches a host, `https://cdn.example.com/files/*` a whole
  link.
- *Regular expression*: matched anywhere in the link.

*Test a link* shows whether a link matches. With the preset selector of the add dialogs on
*Auto-match by link* (the default), the first enabled preset that matches a link is applied
to it. Choosing a preset by name applies it to every link in the dialog, and *None* applies
none. Where a preset sets a value, that value replaces what the dialog says; everything the
preset leaves alone comes from the dialog. **Import** and **Export** read and write all
presets as a JSON file.

## After the download

The tab *Save / after download* of each add dialog, and the defaults on the
[Plugins](plugins.md) page, decide what happens to a finished file:

1. **Checksum** is verified when one was given.
2. **Archives are extracted** when that option is on.
3. A **user script** may encrypt, rename or re-arrange the files.
4. The result is **saved** to the folder, **uploaded** to a cloud remote, or both.
5. A row is added to the **spreadsheet log**.

If a file with the same name already exists in the destination, the setting *If a file with
the same name exists* applies: keep both (a number is added), overwrite, or keep the
existing file.

## Scheduler

**Scheduler** controls when downloads may run and what happens when they are done.

- **Rules**: *Downloads may run only during* a time window on chosen weekdays, or *Limit
  the total speed during* a window. Windows may cross midnight. Outside every "run" window
  the queue waits and the status bar says so; running downloads are paused at the end of a
  window and continue at the next one.
- **When all downloads have finished**: do nothing, close the app, sleep, hibernate, shut
  down, or run a command. A countdown with a *Cancel* button is shown first.

## Settings

*Tools → Settings* (*Ctrl+,*). Changes apply immediately.

| Tab | Main settings |
|---|---|
| General | Download folder, folder for unfinished downloads, default add button, name conflicts, theme, resume on startup, confirmation before removing. |
| Network | Concurrent downloads, connections per download, minimum split size, global speed limit, default engine, retries and delays, timeouts, redirects, proxy, default User-Agent, TLS, file allocation. |
| Media | Defaults for every option of the media dialog, extra yt-dlp arguments for all media downloads. |
| Engines and verification | Extra aria2 arguments, seed time for torrents, always compute a checksum of finished files. |
| Notifications | Desktop notifications when a download completes, fails, or the queue has finished. |
| Debugging | Log level, how long logs are kept, HTTP trace recording, hiding secrets. |

How the connection settings interact: a file is split into at most *Connections per
download* pieces, none smaller than *Minimum split size*. When a connection finishes early,
the largest remaining piece is split again, so all connections stay busy until the end.
The global speed limit is shared by all downloads; the status bar has a quick switch for it.

## Debugging

- **Debug console** (*Ctrl+L*): the live log of the whole app, filtered by level and by text
  or scope (`http`, `ytdlp`, a download id). The recording level can be raised to `debug` or
  `trace` there.
- Per download: the *Log* and *HTTP trace* tabs.
- **Copy as cURL** in the row menu gives a command that repeats the request outside the app.
- *Hide secrets* (on by default) masks Authorization headers, cookies and keys in logs and
  traces. Switch it off only while you need to see them.
- *Tools → Open Logs Folder* opens the log files; they are kept for 14 days by default.
- **Debug bundle** in the Debug console writes a zip with the recent logs, the download
  list and the settings, with secrets removed, to attach to a bug report.
- *Tools → Toggle Developer Tools* (*F12*) opens Chromium's developer tools for the app
  window.

## Updates

*Help → Check for Updates* compares your version with the latest release on GitHub. The
Windows installer version, the Linux `.deb` package and the AppImage can download and
install an update themselves: the `.deb` asks for your password to install the new package,
the AppImage replaces its own file. The portable zip opens the release page. The external tools are updated separately in the Binary manager with
*Update / reinstall* on each tool, which fetches the current release of that tool.

## Where things are stored

| What | Where |
|---|---|
| Settings, download list, presets, profiles, logs, tools, rclone configuration, history | Windows, installed version: `%APPDATA%\AIO Downloader`. Portable version: the `data` folder next to `AIO Downloader.exe`. Linux: `~/.config/AIO Downloader`. *Tools → Open Data Folder* opens it. |
| Unfinished downloads | A hidden folder `.aio-incomplete` inside the download folder, or the folder set in *Settings → General*. |
| Finished downloads | The download folder, or the folder chosen per download. |

Removing the data folder resets the app completely. Uninstalling (or `sudo apt remove aio-downloader`) does not delete it.
