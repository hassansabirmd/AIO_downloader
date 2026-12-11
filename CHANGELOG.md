# Changelog

The section of a version is used as the text of its GitHub release.

## 0.5.0

### New

- **Linux version, built for Ubuntu** (22.04 and later, 64-bit), in two forms:
  - `aio-downloader_0.5.0_amd64.deb`: install with
    `sudo apt install ./aio-downloader_0.5.0_amd64.deb`. Adds *AIO Downloader* to the
    applications menu and the `aio-downloader` command, installs aria2 with it, and keeps
    Chromium's sandbox on Ubuntu 24.04 through an AppArmor profile.
  - `AIO-Downloader-0.5.0-x86_64.AppImage`: runs without installing (make it executable,
    then start it). Needs no libfuse2.

  Both update themselves from *Help → Check for Updates*: the package asks for your
  password, the AppImage replaces its own file. Settings are kept in
  `~/.config/AIO Downloader`.
- On Linux the Binary manager uses a full 7-Zip of the system (`7z`, `7zz`) when there is
  one, so RAR archives can be extracted (`sudo apt install 7zip 7zip-rar`), and tells which
  package provides a missing tool.

## 0.4.1

### Fixed

- A click outside a dialog no longer closes it. An accidental click next to the folder
  listing dialog threw away a running or finished scan, and the other add and edit dialogs
  lost what was typed. Dialogs close with *Cancel*, the buttons that finish them, or *Esc*.
- While a folder scan is running, *Esc* does not close the dialog either; press **Stop**
  first.

## 0.4.0

### New

- **Save a scanned folder list without downloading.** *Save list…* in the folder listing
  dialog writes the selected files to a file: `.jsonl` (can be opened again), `.csv` (a
  table with folder, name, size and link) or `.txt` (links only).
- **Open saved list…** loads such a list in place of a scan, to filter it and download from
  it later.
- The scan shows how many files and folders it has found while it runs.

### Fixed

- **Very large folders no longer exhaust the memory.** Adding a folder with about a million
  files made the app crash. A scan is now kept on disk instead of in memory, and a folder
  with more than 500 files enters the download list a few hundred files at a time:
  finished files leave the list (their results stay on disk), failed ones stay for a retry,
  and the group row counts the whole folder. The position survives closing the app.
- A folder stops taking new files when 1,000 of them have failed, instead of failing
  through the rest.
- Two downloads that finished at the same moment under the same file name could replace
  one another instead of one being renamed.
- A download that finished while the app was closing could be fetched again on the next
  start.
- On Windows the temporary folder is no longer marked hidden once per download, which
  started one extra process for every file.

### Changed

- *Select all* and *Select none* in the folder dialog are gone: all files that pass the
  filters are selected, single files can be unticked, and *Tick all again* undoes that.
- The files of a folder are announced once, by the folder, when all of them are done.

## 0.3.1

### Changed

- A folder listing scan has no size limit any more (it stopped at 2,000 folders or 20,000
  files). A limit can be set under *Settings → Network → Folder listings*: *Most folders
  one scan reads* and *Most files one scan lists*, `0` = no limit.

## 0.3.0

### New

- **Folder listings.** *Add → Folder listing* (*Ctrl+Shift+D*) downloads the files of a
  folder page of a web server ("Index of /…"), with its sub-folders.
  - **Scan** reads the folder and the folders below it, down to a level you choose, and
    lists every file with its size where the page shows one.
  - Filter the files with patterns (`*.zip, *.iso`, or skip `*.txt, thumbs/*`) and untick
    single files.
  - The files are saved in the same folders as on the server, below a folder you can name.
  - Headers, cookies or a login profile from the *Request* tab are used for reading the
    pages and for every file.
  - The folder is one group in the list; its options can be edited later like any other
    download, and a new destination keeps the sub-folders.
  - Works with the folder pages of Apache, nginx, IIS, lighttpd, Caddy and similar servers.

## 0.2.1

### Fixed

- *Download update* in the installed app failed with "Cannot read properties of undefined
  (reading 'downloadUpdate')". The update is downloaded and installed from inside the app
  again.

Versions 0.1.0 and 0.2.0 cannot update themselves because of this error: install 0.2.1
once with the installer from this page. Settings and the download list are kept.

## 0.2.0

### New

- **Edit a download after it was added.** The link, the request (method, headers,
  cookies, payload, browser profile, proxy), the download options, the media format, the
  destination and the plugins of a download can be changed while it is in the list and
  not finished. Open *Edit options* from the context menu of a download, the **Edit**
  button in the toolbar, *Downloads → Edit Options of Selected…* (*Ctrl+E*) or the
  *Options* tab of the details panel.
  - *Save and retry* / *Save and start* apply the changes and start right away, for
    example after correcting the headers of a failed download.
  - A running download pauses for a moment and continues with the new options.
  - Partial data is kept, also when an expired link is replaced by a fresh one for the
    same file. Steps that already finished (download, checksum, unpacking …) are not
    repeated; *Download again from the beginning* does that on request.
  - Several downloads can be edited at once: only the fields that were changed are
    applied to all of them.
  - Editing a multi-part set or a playlist applies to its members.
- **Paste a whole set of headers.** Headers copied with the name on one line and the
  value on the next are understood, next to the usual `Name: value` lines:

  ```
  Accept-Encoding:
  gzip
  User-Agent:
  Mozilla/5.0 (Windows NT 10.0; Win64; x64)
  ```

  Use the new **Paste headers…** button of the header list or paste straight into any
  name or value box. Headers that are already in the list get the pasted value.

### Changed

- Headers that belong to one connection or one request body (`Connection`,
  `Content-Length`, `Transfer-Encoding`, `Keep-Alive`, `Upgrade`, `Expect`, `TE`) are no
  longer sent as typed; a copied value could make every request fail. HTTP/2 pseudo
  headers are ignored.
- A custom `Host` header is not carried over to another host on a redirect, and the log
  warns when it differs from the host of the link.
- If a server compresses a part of a segmented download (possible with a custom
  `Accept-Encoding`), the download falls back to a single connection instead of writing
  unusable data.

### Fixed

- Retrying after a failed upload in *Local folder and cloud remote* mode uploads the file
  instead of finishing with only the local copy.
- In a narrow window *Start all*, *Pause all* and *Clear completed* stay together when
  the toolbar wraps.

## 0.1.0

First release: media downloader on yt-dlp and FFmpeg, file downloader with full control
of the request, multi-part sets, browser profiles, site presets, scheduler, plugins
(cloud upload with rclone, user scripts, spreadsheet log), Windows installer and portable
zip.
