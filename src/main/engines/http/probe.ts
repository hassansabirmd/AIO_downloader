import type { ProbeInfo } from '@shared/types';
import { fileNameFromContentDisposition, fileNameFromUrl } from '@shared/util';
import { describeError, httpErrorFor, type HttpClient } from './client';

export function emptyProbe(url: string): ProbeInfo {
  return {
    at: Date.now(),
    ok: false,
    error: '',
    finalUrl: url,
    status: 0,
    size: -1,
    resumable: false,
    fileName: fileNameFromUrl(url),
    contentType: '',
    etag: '',
    lastModified: '',
  };
}

export function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | null {
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(value || '');
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? -1 : Number(m[3]) };
}

/**
 * Finds size, file name and range support with a single `GET Range: bytes=0-0`.
 * A ranged GET is used instead of HEAD because presigned and one-time URLs often reject HEAD,
 * and because it proves that ranges actually work rather than trusting Accept-Ranges.
 * Requests with a method other than GET are not probed (they may have side effects).
 */
export async function probeHttp(client: HttpClient, url: string, method: string, signal?: AbortSignal): Promise<ProbeInfo> {
  const info = emptyProbe(url);
  if (method.toUpperCase() !== 'GET') {
    info.ok = true;
    info.error = `not probed (${method.toUpperCase()} request)`;
    return info;
  }
  try {
    const res = await client.send({ Range: 'bytes=0-0' }, { segment: -1, signal });
    res.body.destroy();
    info.status = res.status;
    info.finalUrl = res.url || url;
    info.contentType = res.headers['content-type'] || '';
    info.etag = res.headers['etag'] || '';
    info.lastModified = res.headers['last-modified'] || '';
    const cd = fileNameFromContentDisposition(res.headers['content-disposition']);
    info.fileName = cd || fileNameFromUrl(info.finalUrl) || fileNameFromUrl(url);

    if (res.status === 206) {
      const cr = parseContentRange(res.headers['content-range']);
      info.size = cr ? cr.total : -1;
      info.resumable = !!cr && cr.total > 0;
      info.ok = true;
    } else if (res.status === 200) {
      const encoded = !!res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity';
      const len = Number(res.headers['content-length']);
      info.size = !encoded && Number.isFinite(len) && res.headers['content-length'] !== undefined ? len : -1;
      info.resumable = false;
      info.ok = true;
    } else if (res.status === 416) {
      // Empty resource: a range request for byte 0 cannot be satisfied.
      info.size = 0;
      info.ok = true;
    } else {
      info.error = httpErrorFor(res, 'Probe').message;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    info.error = describeError(err);
  }
  return info;
}
