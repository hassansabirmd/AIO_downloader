// Pure helpers shared by main and renderer.

export function formatBytes(n: number, digits = 2): string {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? Math.min(digits, 1) : digits)} ${units[i]}`;
}

export function formatSpeed(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${formatBytes(n)}/s`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction < 0) return '';
  return `${(Math.min(1, fraction) * 100).toFixed(1)}%`;
}

/** Parses "500k", "2.5M", "1g", "1048576" into bytes. Returns 0 for empty/invalid. */
export function parseSize(text: string): number {
  const m = /^\s*([\d.]+)\s*([kmgt]?)(i?b)?(\/s)?\s*$/i.exec(text || '');
  if (!m) return 0;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return 0;
  const mult = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[m[2].toLowerCase()] ?? 1;
  return Math.round(v * mult);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Makes a string safe as a single file name on Windows and POSIX. */
export function sanitizeFileName(name: string, fallback = 'download'): string {
  let s = (name || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s) s = fallback;
  if (WINDOWS_RESERVED.test(s)) s = `_${s}`;
  if (s.length > 200) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

/** Sanitizes a relative folder path ("a/b\\c") into safe forward-slash segments. */
export function sanitizeRelDir(dir: string): string {
  return (dir || '')
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => sanitizeFileName(p, '_'))
    .join('/');
}

export function fileNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      /* keep raw */
    }
    return sanitizeFileName(decoded, u.hostname || 'download');
  } catch {
    return 'download';
  }
}

/** RFC 6266 / 5987 Content-Disposition file name extraction. */
export function fileNameFromContentDisposition(value: string | undefined): string {
  if (!value) return '';
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) {
    try {
      const charset = (star[1] || 'utf-8').toLowerCase();
      const raw = star[2].trim().replace(/^"|"$/g, '');
      if (charset === 'utf-8' || charset === 'utf8') return sanitizeFileName(decodeURIComponent(raw), '');
      return sanitizeFileName(unescape(raw), '');
    } catch {
      /* fall through */
    }
  }
  const quoted = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(value);
  if (quoted) return sanitizeFileName(quoted[1].replace(/\\(.)/g, '$1'), '');
  const plain = /filename\s*=\s*([^;]+)/i.exec(value);
  if (plain) return sanitizeFileName(plain[1].trim(), '');
  return '';
}

export function splitExt(name: string): [string, string] {
  const m = /^(.*?)((?:\.tar)?\.[A-Za-z0-9]{1,8})$/.exec(name);
  if (!m || !m[1]) return [name, ''];
  return [m[1], m[2]];
}

export function uid(prefix = ''): string {
  const rnd = Math.random().toString(36).slice(2, 10);
  return `${prefix}${Date.now().toString(36)}${rnd}`;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Recursively merges `patch` into a copy of `base`. Arrays and primitives are replaced. */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

/** Splits a command line into argv, honouring single and double quotes. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < (text || '').length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && (text[i + 1] === '"' || text[i + 1] === '\\')) cur += text[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else cur += c;
  }
  if (cur || has) out.push(cur);
  return out;
}

/** Quotes argv for display as a single copyable command line. */
export function quoteArgs(args: string[]): string {
  return args.map((a) => (a === '' || /[\s"'&|<>^%;()]/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)).join(' ');
}

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-amz-security-token)$/i;

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k] = SECRET_HEADER.test(k) ? redactValue(v) : v;
  return out;
}

export function redactValue(v: string): string {
  if (!v) return v;
  return v.length <= 8 ? '••••' : `${v.slice(0, 4)}••••(${v.length})`;
}

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`, 'i');
}

/** Renders "{name}" style templates. Unknown keys are left empty. */
export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return (template || '').replace(/\{([a-zA-Z_][\w]*)\}/g, (_, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? '' : String(v);
  });
}

export function dateVars(d = new Date()): Record<string, string> {
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    yyyy: String(d.getFullYear()),
    mm: p(d.getMonth() + 1),
    dd: p(d.getDate()),
    hh: p(d.getHours()),
    min: p(d.getMinutes()),
    ss: p(d.getSeconds()),
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
  };
}

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
