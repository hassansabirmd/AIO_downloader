'use strict';

/*
 * AIO Downloader example script (JS mode): renaming and nested folders.
 * File contents are never touched.
 *
 * beforeDownload  adds sub folders per site and/or month before the download starts and can
 *                 fix the file name up front.
 * transform       sorts the finished files into type folders and tidies their names.
 *
 * Result layout with the defaults:  <download folder>/<host>/<type>/<name>
 *
 * Parameters (all optional):
 *   bySite     "false" to skip the folder named after the host (default "true")
 *   byMonth    "true" adds a "YYYY-MM" folder
 *   byType     "false" to skip the type folder: video, audio, images, archives,
 *              documents, other (default "true")
 *   name       fixed file name template applied before the download, placeholders
 *              {name} {stem} {ext} {date} {host} {id}. Example: "{date} {stem}{ext}".
 *              Leave empty to keep the name the server suggests.
 *   tidy       "true": lower-case names, whitespace → "-"
 *   prefix     text put in front of every stored file name
 */

const TYPES = {
  video: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'flv', 'ts', 'm4v', 'wmv'],
  audio: ['mp3', 'm4a', 'opus', 'ogg', 'flac', 'wav', 'aac', 'wma'],
  images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'heic'],
  archives: ['zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'zst', 'iso'],
  documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'epub', 'csv'],
};

function isTrue(value, fallback) {
  const text = String(value === undefined ? '' : value).trim();
  if (!text) return fallback;
  return /^(1|true|yes|on)$/i.test(text);
}

function splitName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

function typeOf(name) {
  const ext = splitName(name)[1].slice(1).toLowerCase();
  for (const [type, list] of Object.entries(TYPES)) if (list.includes(ext)) return type;
  return 'other';
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, month: `${d.getFullYear()}-${pad(d.getMonth() + 1)}` };
}

exports.beforeDownload = (ctx) => {
  // Parts of a multi-part set are joined under their own names; leave them alone.
  if (ctx.task.group && ctx.task.group.type === 'multipart') return {};
  const params = ctx.params || {};
  const host = hostOf(ctx.task.url);
  const { date, month } = today();

  const folders = [];
  if (isTrue(params.bySite, true) && host) folders.push(host);
  if (isTrue(params.byMonth, false)) folders.push(month);

  const result = { dir: folders.join('/'), meta: { sortedBy: 'rename-nested' } };
  if (params.name) {
    const [stem, ext] = splitName(ctx.task.name);
    result.name = String(params.name).replace(/\{(\w+)\}/g, (_, key) => ({ name: ctx.task.name, stem, ext, date, host, id: ctx.task.id })[key] ?? '');
  }
  ctx.log(`folder: ${result.dir || '(download folder)'}${result.name ? `, name: ${result.name}` : ''}`);
  return result;
};

exports.transform = (ctx) => {
  const params = ctx.params || {};
  const byType = isTrue(params.byType, true);
  const tidy = isTrue(params.tidy, false);
  const prefix = params.prefix ? String(params.prefix) : '';

  const files = ctx.files.map((file) => {
    let name = file.name;
    if (tidy) name = name.toLowerCase().replace(/\s+/g, '-');
    name = prefix + name;
    // Same path: the app keeps hashes and original name and only moves the file to dir/name.
    return {
      path: file.path,
      name,
      dir: [byType ? typeOf(file.name) : '', file.dir].filter(Boolean).join('/'),
    };
  });
  return { files };
};
