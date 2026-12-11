# Plugins

Three optional plugins work on a download after its bytes have arrived. They are configured
on the **Plugins** page and can be combined freely.

| Plugin | What it does |
|---|---|
| [Cloud upload](#cloud-upload-rclone) | Sends finished files to Google Drive, OneDrive, Cloudflare R2, S3 and any other storage rclone supports, instead of or in addition to the local folder. |
| [User scripts](#user-scripts) | Runs your own code before and after a download: encryption, renaming, nested folders. |
| [Spreadsheet log](#spreadsheet-log) | Writes one row per finished file to an Excel workbook and/or CSV file, including encryption keys reported by a script. |

Order for one download:

```
download → join / verify / extract / re-encode → user script → save locally and/or upload → spreadsheet row
```

So a script sees the finished file before it leaves the computer, the upload sends what the
script produced, and the spreadsheet records where it finally went.

## Cloud upload (rclone)

Uploads are done by [rclone](https://rclone.org), a separate open-source program. Install
it from **Binary manager** (one click), then switch on **Cloud upload** on the Plugins page.

Files are downloaded to disk first and uploaded afterwards. With the destination *Cloud
remote only* the local copy is deleted once rclone reports a successful upload, so the
disk needs room for the largest download but nothing stays behind.

### Adding a remote

A *remote* is a named storage account. Press **Add remote**, choose the storage and fill in
the form:

| Storage | What you need |
|---|---|
| Google Drive | Nothing up front. Your browser opens for the Google sign-in. Optional: limit access to files created by this app (`drive.file`), a root folder ID, your own OAuth client ID and secret (recommended for heavy use). |
| Microsoft OneDrive | Browser sign-in. The default drive of the account is used. |
| Dropbox | Browser sign-in. |
| Cloudflare R2 | Account ID, access key ID and secret access key of an R2 API token (R2 → *Manage API tokens*). |
| Amazon S3 or S3-compatible | Provider, access key ID, secret access key, region; endpoint for Wasabi, MinIO and similar. |
| Backblaze B2 | Application key ID and application key. |
| SFTP server | Host, port, user, password or private key file. |
| WebDAV / Nextcloud | WebDAV URL, server type, user, password. |
| FTP server | Host, port, user, password. |
| Local or network folder | A folder path such as `D:\Archive` or `\\nas\share`. Useful to test a setup, or to copy finished files to a NAS. |

For anything else (Mega, pCloud, Box, Azure Blob, an encrypted `crypt` remote on top of
another remote …) press **Advanced (rclone config)**: a terminal opens with rclone's own
`config` dialog, working on the same configuration file. Remotes created there appear in the
list after **Refresh**.

**Test** lists the top level of a remote to prove that the credentials work.

The configuration lives in `rclone\rclone.conf` inside the app's data folder
(*Tools → Open Data Folder*). It is separate from any rclone setup you may already have, and
it contains your access tokens: treat it like a password file. To reuse an existing rclone
configuration, copy its sections into this file.

### Choosing where a download goes

Defaults for new downloads are set on the Plugins page:

- **Default destination**: *Local folder*, *Cloud remote only*, or *Local folder and cloud
  remote*.
- **Default remote** and **Default remote path**.

Every add dialog has a tab *Save / after download* where the same three values can be
changed for the downloads being added. A [site preset](user-guide.md#site-presets) can set
them per site.

The remote path is a folder below the remote. For bucket storage (R2, S3, B2) it starts with
the bucket name: `my-bucket/downloads`. Placeholders:

| Placeholder | Replaced by |
|---|---|
| `{yyyy}` `{mm}` `{dd}` | Year, month, day of the upload |
| `{date}` | `YYYY-MM-DD` |
| `{host}` | Host name of the link, e.g. `cdn.example.com` |
| `{kind}` | `file` or `media` |
| `{id}` | Internal id of the download |

The uploaded file ends up at

```
<remote>:<remote path>/<sub-folders set by a script>/<file name>
```

Example: remote `r2`, path `backups/{yyyy}-{mm}`, file `report.pdf` →
`r2:backups/2026-12/report.pdf`.

### Progress, errors, retries

The upload is part of the stage *Save / upload* of a download and has its own progress,
speed and ETA in the table and in the *Overview* tab. The exact rclone command line and
rclone's messages are in the *Log* tab.

If an upload fails, the download is marked as failed and the file stays in the temporary
folder. **Retry** repeats only the upload; nothing is downloaded or processed again. rclone
itself already retries failed transfers and verifies checksums where the storage supports
them.

### Tuning

- **Upload bandwidth limit**: an rclone `--bwlimit` value such as `2M`, or a timetable like
  `08:00,512k 23:00,off`.
- **Extra rclone flags**: appended to every upload, for example
  `--transfers 4 --drive-chunk-size 64M` or `--s3-upload-concurrency 8`.

## User scripts

A script can

- before a download: set the file name, add sub-folders, add request headers, or skip it;
- after a download: replace the files (encrypt, convert), rename them and place them into
  nested folders, and return metadata such as encryption keys.

Scripts are JavaScript files, run by the runtime built into the app, or any command line
(Python, PowerShell, an executable). Add them on the Plugins page under **User scripts**,
mark one as default if most downloads should use it, and try them in the **Script tester**.

Ready-made examples come with the app: AES-256-GCM encryption in JavaScript, Python and
PowerShell, a matching decryption tool, and a renaming / folder-layout script (folder
`resources\examples\scripts` of the installation). **Add example** on the Plugins page
copies one of the encryption scripts into your data folder and adds it to the list.

A typical setup for "encrypt, hide the names, upload":

1. **Add example → AES-256-GCM encryption — JavaScript**. Press *Edit* on the new entry and
   add the parameters `obfuscate` = `true` and `dir` = `vault/{shard}`. Make it the default.
2. Set the default destination to *Cloud remote only*.
3. Switch on the spreadsheet log with *Include encryption keys*.

Each download is then encrypted with its own key, uploaded as
`vault/<2 hex chars>/<32 hex chars>.bin`, removed from the disk, and the spreadsheet gets a
row with the original name, the remote location, key, IV and authentication tag.

The full contract for writing your own script, with all fields, is in the
[Scripting guide](scripting.md).

## Spreadsheet log

Switch on **Spreadsheet log** to keep a record of every finished download:

- `downloads.xlsx`: an Excel workbook with a frozen header row and filters.
- `downloads.csv`: the same rows as UTF-8 CSV, for scripts and other programs.

Both are written to the folder you choose, or to `history` inside the app's data folder.
Either format can be switched off.

One row is written per stored file (a playlist entry, an extracted archive member, an
encrypted output each get their own row). Columns:

| Column | Content |
|---|---|
| Task ID, Status, Kind, Engine | Identity of the download; status is `completed` or `failed` |
| URL | The link that was added |
| Original name | Name before a script changed it |
| Final name | Name the file was stored under |
| Size (bytes), Size | Size of the stored file |
| Saved to | Full local path; empty when the file was only uploaded |
| Remote | `remote:path` of the uploaded copy; empty without upload |
| Added, Started, Finished | Local date and time |
| Duration (s), Average speed | From start to finish of the download |
| MD5, SHA-1, SHA-256, SHA-512 | Checksums that were computed (see *Settings → Engines and verification*) |
| Script | Name of the user script that was applied |
| Encryption, Key, IV / nonce, Auth tag, Salt, Password | Values a script returned as metadata |
| Other meta (JSON) | Any other metadata of the download |
| Group | Multi-part set, playlist or folder listing the download belongs to |
| Error | Error message of a failed download |

Options:

- **Include failed downloads**: failed downloads get a row with the error message.
- **Include encryption keys**: when off, key material is written as `(hidden)`, in the
  files and in the internal journal. Keys of those downloads cannot be shown later.
- *Record this download in the spreadsheet log* in the add dialogs excludes single
  downloads.

Good to know:

- Excel locks a workbook while it is open. Rows are never lost: every row first goes to an
  internal journal (`history.jsonl` in the same folder), and the workbook is brought up to
  date as soon as it can be written. The Plugins page shows when rows are pending.
- **Rebuild files** recreates the workbook and the CSV from the journal, for instance after
  deleting or damaging one of them. Deleting `history.jsonl` starts a new log.
- Cells that come from a server (names, titles, error messages) and start with `=`, `+`,
  `-` or `@` are neutralized in the CSV so a spreadsheet program does not run them as
  formulas.
- With keys included, the log can decrypt every file it lists. Keep it somewhere safe and
  out of the folder you upload.
