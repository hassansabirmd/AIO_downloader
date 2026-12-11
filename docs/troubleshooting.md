# Troubleshooting

First stop for any failed download: select it and open the **Log** tab of the details panel.
It shows what was tried, the answer of the server or the tool, and the exact command line of
yt-dlp, FFmpeg, aria2 or rclone. The **HTTP trace** tab shows each request and response.
*Right-click → Copy error message* copies the error text.

- [Installing and starting](#installing-and-starting)
- [External tools](#external-tools)
- [File downloads](#file-downloads)
- [Media downloads](#media-downloads)
- [Logins and cookies](#logins-and-cookies)
- [Multi-part sets, checksums, archives](#multi-part-sets-checksums-archives)
- [Cloud upload](#cloud-upload)
- [Scripts](#scripts)
- [Spreadsheet log](#spreadsheet-log)
- [Scheduler, notifications, power actions](#scheduler-notifications-power-actions)
- [Reporting a problem](#reporting-a-problem)

## Installing and starting

**Windows shows "Windows protected your PC" (SmartScreen).**
The installer and the app are not signed with a code-signing certificate. Choose *More
info → Run anyway*. The files published on the project's GitHub releases page are built by
GitHub Actions from the public source.

**Linux: the AppImage does not start.**
Make the file executable first (*Properties → Allow executing file as program*, or
`chmod +x` on the file). If it still does not start, run it from a terminal to see the
message:

- *fusermount3: … not found* or *Cannot mount AppImage*: FUSE is missing. On Ubuntu and
  Debian `sudo apt install fuse3`. Without FUSE the AppImage also runs as
  `./AIO-Downloader-<version>-x86_64.AppImage --appimage-extract-and-run`.
- Chromium's sandbox needs user namespaces. Ubuntu 24.04 and later allow them only to
  programs with an AppArmor profile; the AppImage then starts without the sandbox by itself.
  The `.deb` package installs such a profile and keeps the sandbox.

**Linux: the `.deb` does not install.**
Install it with apt, not with `dpkg -i`, so the libraries it needs are installed too:
`sudo apt install ./aio-downloader_<version>_amd64.deb` (the `./` is needed).

**"Download update" fails in version 0.1.0 or 0.2.0.**
Those versions could find an update but not download it. Install the current version once
from the release page (*Open release page* in the same dialog); from 0.2.1 on, updates
install from inside the app.

**A second start only brings the first window to the front.**
That is intended: one instance owns the download list.

**The portable version does not keep its settings.**
The portable zip must be extracted to a folder you can write to (not `Program Files`), and
the file named `portable` next to `AIO Downloader.exe` must stay there. Settings are then
kept in the `data` folder beside it.

**Start over with factory settings.**
Close the app and rename the data folder (*Tools → Open Data Folder* shows where it is).
A new one is created at the next start.

## External tools

**"… was not found" / a tool is shown as missing.**
Open **Binary manager** and install it, or enter the path of your own copy under *Use this
executable instead*. **Check again** re-reads the state after you installed something
outside the app.

**Installing a tool fails.**
The downloads come from `github.com` (yt-dlp, FFmpeg, aria2, Deno) and `downloads.rclone.org`.
A proxy set in *Settings → Network* is used for them too. Messages and their usual causes:

- *Checksum mismatch for …*: the download was cut off or altered on the way. Try again;
  if it persists, a proxy or security product is rewriting the file.
- *The downloaded … does not run on this system*: an antivirus quarantined or blocked the
  file. yt-dlp in particular is sometimes flagged; allow the app's `bin` folder in the
  antivirus or install the tool yourself and set its path.

**yt-dlp worked yesterday and fails today on one site.**
Sites change often and yt-dlp follows with frequent releases. *Binary manager → yt-dlp →
Update / reinstall* fetches the current one. This fixes most sudden extractor errors.

## File downloads

**HTTP 403 Forbidden / 401 Unauthorized.**
The server wants something your browser sends and the app does not:

1. In the browser, open the developer tools (*F12*), *Network* tab, start the download,
   right-click the request → *Copy as cURL*.
2. In the app: *File → Import from cURL Command* and paste. Method, headers, cookies and
   payload are taken over.

Usually it is the *Referer*, a cookie or an *Authorization* header. If the link only works
while logged in, use a [browser profile](user-guide.md#browser-profiles).

The failed download does not have to be added again: select it, press **Edit** (*Ctrl+E*,
or right-click → *Edit options…*), correct the headers or cookies on the *Request* tab and
choose *Save and retry*. Headers copied from the browser can be
[pasted in one go](user-guide.md#pasting-headers).

**403 or 404 right after pasting a full set of headers.**
The pasted set probably contains a `Host` header from another request (the page instead
of the file, or a CDN with a different name). The log of the download then says
*the custom Host header … differs from the host of the link*. Open *Edit options*, remove
or untick the `Host` row and retry.

**The link works in the browser but expires in the app.**
Signed links (with `token=`, `expires=`, `X-Amz-Signature=` …) are valid for minutes.
Add them right after copying and use *Start now*. A download that was paused for longer
than the lifetime of its link cannot be resumed with the same link: copy a fresh link,
open **Edit options** (*Ctrl+E*) on the download, replace the link and choose *Save and
start*. The data already downloaded is kept as long as it is still the same file.

**Only one connection is used / "no range support".**
Several connections need a server that answers range requests. Some servers do not, and
any request with a method other than GET or with a payload is never split. The download
still works, on one connection, and cannot be resumed after an interruption.

**Download fails with 429, 503 or connection resets when using many connections.**
The server limits connections per client. Lower *Connections per file* for that download
(or create a site preset with a lower value); 2 to 4 is safe for most hosts.

**"Partial download is no longer valid".**
The file on the server changed between two sessions (different ETag or modification date).
The download starts again from the beginning, because mixing two versions would produce a
broken file.

**"Download ended early" / "Size mismatch".**
The connection closed before all bytes arrived, more often than the retry limit allows.
*Retry* continues from what is already on disk. For an unstable connection raise *Retries
per connection* in *Settings → Network*.

**Certificate errors.**
For a server with a self-signed or expired certificate, tick *Ignore TLS certificate
errors* on the *Request* tab of that download. Behind a corporate proxy that inspects TLS,
all downloads fail this way; the same switch exists globally in *Settings → Network*, at
the cost of no longer verifying who you are talking to.

**Speed is lower than in the browser.**
Check the speed limit in the status bar and in the scheduler, then try fewer connections:
some servers throttle each connection so that more connections do not help. On a slow disk,
*Settings → Network → File allocation* set to *Grow while downloading* can help.

**aria2: "can only send GET requests" or "supports HTTP proxies only".**
The aria2 engine cannot send other methods or use a SOCKS proxy. Set *Engine* to *Built-in
HTTP engine* for that download.

## Media downloads

**HTTP Error 403 on an m3u8 link.**
The stream server checks where the request comes from. On the *Request* tab of the media
dialog set the *Referer* to the page the player is on, and add any token header the
player sends (find it in the browser's network panel; the cURL import of the file dialog
shows what a request contains). Headers set there are sent with the playlist, the key and
every segment.

**"Requested format is not available".**
The chosen quality or custom format expression matches nothing for this video. Press
**Analyze** to see what exists and click a format, or set *Quality* to *Best available*.

**"Unsupported URL".**
yt-dlp has no extractor for the page and found no stream in it. Find the stream link
itself (an `.m3u8` or `.mpd` request in the browser's network panel) and add that.

**YouTube: missing formats, "Sign in to confirm", or throttled speed.**
Install **Deno** in the Binary manager (yt-dlp needs a JavaScript runtime for YouTube),
update yt-dlp, and if a sign-in is required use *Cookies from an installed browser* on the
*Advanced* tab.

**Video and audio are separate files, or the result is `.ts` / `.webm` instead of `.mp4`.**
FFmpeg is missing or was not found, so nothing could be merged or remuxed. Install it in
the Binary manager. To force a container, set *Container* on the *Format and codecs* tab.

**Re-encoding fails at once with a hardware encoder.**
NVENC, Quick Sync and AMF need the matching graphics hardware and a current driver. Choose
a CPU encoder (x264, x265, SVT-AV1) to rule that out. The FFmpeg error is in the Log tab.

**Subtitles are missing.**
Analyze lists the languages that exist. *Languages* takes yt-dlp patterns: `en.*` matches
`en`, `en-US`, `en-GB`. Tick *Include automatically generated subtitles* for sites that
only have those.

**A DRM-protected stream fails or produces an unplayable file.**
Widevine, PlayReady and FairPlay streams cannot be downloaded by this app.

**A live stream never finishes.**
A live download runs until the stream ends; that is what recording a live stream means.
*Pause* stops it, and the partial data stays in the temporary folder of the download.

## Logins and cookies

**The site says "browser not supported" or refuses the login in a profile window.**
Some sign-in pages, Google's most of all, block embedded browsers. Log in with your normal
browser instead and hand over its cookies: export them with a cookies.txt extension and
paste the file content into the *Cookies* field, or for media use *Cookies from an
installed browser*.

**The download still gets the login page although the profile is logged in.**
- Check that the profile is selected on the *Request* tab of that download.
- Open the profile window and reload the site: the session may have expired.
- Set *Network stack* to *Browser session (Chromium)*, so the request is made by the
  browser itself. That helps on sites with challenge pages.

**Cookies from an installed browser fail for Chrome or Edge.**
Current Chromium browsers lock and encrypt their cookie database while running. Close the
browser first, or use Firefox, or use a cookies.txt export.

## Multi-part sets, checksums, archives

**"This link does not match the chosen pattern".**
Set *Naming pattern* to *Detect automatically*, or describe the names with a custom
template: replace the number in the link by `{n}`, `{n:02}`, `{n:03}` … according to its
number of digits.

**The joined file is damaged.**
- A part is missing or incomplete: the group lists every part with its size.
- The parts belong to a real multi-volume archive (`.part1.rar`, `.z01`, `.7z.001` made
  with compression): set *After all parts are downloaded* to *Extract multi-volume archive*
  instead of *Join into one file*.
- If the publisher gives a checksum of the whole file, enter it; the result is then verified
  after joining.

**"Part file is missing … Retry the parts."**
A part was removed from the temporary folder before the join. *Retry* on the group
downloads it again.

**RAR archives are not extracted.**
The 7-Zip that ships with the app cannot open RAR. Install [7-Zip](https://www.7-zip.org)
or WinRAR; it is found automatically (see the 7-Zip entry in the Binary manager).

**"Checksum mismatch".**
The file differs from what the checksum describes. Download it again; if the result is the
same, the published checksum belongs to another version of the file, or the file was
altered at the source.

**Wrong archive password.**
The download fails in the *Extract* stage. Remove it and add the link again with the right
password, or add it without extraction and unpack the archive yourself.

## Cloud upload

**"rclone is not installed".**
Install rclone in the Binary manager.

**"Upload requested but no rclone remote is selected".**
The destination includes the cloud, but neither the download nor the plugin's defaults name
a remote. Choose one on the Plugins page or in the add dialog.

**The browser sign-in for Google Drive, OneDrive or Dropbox never completes.**
rclone waits for the browser to return to `http://127.0.0.1:53682/`. A firewall or another
program using that port blocks it. Close other rclone windows and try again. For Google
Drive, an own OAuth client ID avoids the limits of the shared one.

**Uploads fail after weeks of working.**
The stored token was revoked or expired (changing the account password does that).
Delete the remote on the Plugins page and add it again under the same name.

**R2 / S3: "bucket not found" or "AccessDenied".**
The remote path must start with an existing bucket name: `my-bucket/folder`. The API token
needs write permission for that bucket.

**"Upload to … failed (rclone exit code …)".**
The text after it is rclone's own message; the Log tab has the full output. *Retry* repeats
only the upload. Rate-limit errors from Google Drive (`userRateLimitExceeded`,
`403 quota`) go away after a pause; add `--tpslimit 5` to *Extra rclone flags* to stay
below the limit.

**The disk fills up although the destination is "Cloud remote only".**
Files are staged on disk until their upload has succeeded. Failed uploads keep their file.
Fix the cause and press *Retry*, or remove those downloads to free the space.

## Scripts

**"The script selected for this task … no longer exists".**
The download was added with a script that has since been deleted. It is not saved or
uploaded without it on purpose. Add the script again, or remove the download and add it
with another script.

**"exited without a result line".**
A command script must print `{"type":"result"}` as its last line and exit with code 0,
also for a hook it does not implement.

**"Script returned a file outside the task's work folder".**
New files must be written inside `workDir` (`ctx.tmpPath()` in JavaScript).

**"timed out after … s".**
Raise *Timeout per call* of that script; 0 disables the limit.

**Python: "python is not recognized", or the script prints garbled characters.**
Use the launcher `py -3 "C:\path\script.py"`, and write output as UTF-8.

**PowerShell: "AesGcm" type not found.**
The example needs PowerShell 7 (`pwsh`), not Windows PowerShell 5.1 (`powershell`).

The [Scripting guide](scripting.md) describes every message, and the **Script tester**
reproduces a failure outside of a download.

## Spreadsheet log

**New rows do not appear in the workbook.**
The workbook is open in Excel, which locks it. Close it; the pending rows are written
within seconds. The Plugins page shows *workbook update pending* in the meantime. The same
holds for the CSV file while it is open in Excel.

**The key columns say "(hidden)".**
*Include encryption keys* was off when those downloads finished. The keys were never
stored and cannot be restored.

**Excel shows the CSV with broken special characters.**
Open the `.xlsx` instead, or import the CSV with *Data → From Text/CSV* and choose UTF-8.

## Scheduler, notifications, power actions

**Downloads do not start; the status bar says "Waiting for schedule window".**
A scheduler rule allows downloads only at certain times. Switch the schedule off on the
Scheduler page or change the rule.

**No notifications.**
Check *Settings → Notifications*, the system's own notification settings for AIO Downloader,
and *Do not disturb* / Focus. On Windows the portable version has no Start menu entry, and
Windows may show its notifications without the app's name or not at all.

**The computer did not sleep or shut down after the queue.**
The action runs when the last download of a batch has completed or failed, while the app is
open, and the countdown is not cancelled. A batch with a paused download in it is not
finished. Hibernate must be enabled in Windows. On Linux the actions are
`systemctl suspend`, `hibernate` and `poweroff`; most desktops allow them for the logged-in
user, hibernation often needs extra setup.

## Reporting a problem

1. Set the recording level in the **Debug console** to `debug` and reproduce the problem.
2. Press **Debug bundle** there. The zip contains the logs, the download list, the settings
   and the tool versions. Authorization headers, cookies, proxy passwords, script
   parameters and script metadata (keys) are removed, but links and file names are not:
   look through it before sharing.
3. Open an issue with *Help → Report an Issue* and attach the bundle.
