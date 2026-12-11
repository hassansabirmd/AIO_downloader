# Changelog

The section of a version is used as the text of its GitHub release.

## 0.3.0

### New

- **Linux version, built for Ubuntu** (22.04 and later, 64-bit), in two forms:
  - `aio-downloader_0.3.0_amd64.deb`: install with
    `sudo apt install ./aio-downloader_0.3.0_amd64.deb`. Adds *AIO Downloader* to the
    applications menu and the `aio-downloader` command, installs aria2 with it, and keeps
    Chromium's sandbox on Ubuntu 24.04 through an AppArmor profile.
  - `AIO-Downloader-0.3.0-x86_64.AppImage`: runs without installing (make it executable,
    then start it). Needs no libfuse2.

  Both update themselves from *Help → Check for Updates*: the package asks for your
  password, the AppImage replaces its own file. Settings are kept in
  `~/.config/AIO Downloader`.
- On Linux the Binary manager uses a full 7-Zip of the system (`7z`, `7zz`) when there is
  one, so RAR archives can be extracted (`sudo apt install 7zip 7zip-rar`), and tells which
  package provides a missing tool.

### Fixed

- *Download update* in the update dialog failed: the app found new versions but could not
  download them. Updating from 0.1.0 or 0.2.0 therefore needs one manual download from the
  release page; later updates install from inside the app.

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
