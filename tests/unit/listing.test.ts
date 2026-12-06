import { describe, expect, it } from 'vitest';
import { folderNameFromUrl, listingFilter, parseListing, sizeFromListingText } from '@shared/listing';

const names = (html: string, url: string) => parseListing(html, url).map((e) => `${e.name}${e.dir ? '/' : ''}`);

describe('parseListing', () => {
  it('reads an Apache index page with a table', () => {
    const html = `<html><head><title>Index of /pub</title></head><body><h1>Index of /pub</h1>
<table>
<tr><th><a href="?C=N;O=D">Name</a></th><th><a href="?C=M;O=A">Last modified</a></th><th><a href="?C=S;O=A">Size</a></th></tr>
<tr><td valign="top"><img src="/icons/back.gif" alt="[PARENTDIR]"></td><td><a href="/">Parent Directory</a></td><td>&nbsp;</td><td align="right">  - </td></tr>
<tr><td valign="top"><img src="/icons/folder.gif" alt="[DIR]"></td><td><a href="iso/">iso/</a></td><td align="right">2024-03-01 09:15  </td><td align="right">  - </td></tr>
<tr><td valign="top"><img src="/icons/compressed.gif" alt="[   ]"></td><td><a href="backup%202024.tar.gz">backup 2024.tar.gz</a></td><td align="right">2024-03-01 09:15  </td><td align="right">1.5G</td></tr>
<tr><td valign="top"><img src="/icons/text.gif" alt="[TXT]"></td><td><a href="notes.txt">notes.txt</a></td><td align="right">2024-03-01 09:15  </td><td align="right">812 </td></tr>
</table><address>Apache/2.4.58 (Ubuntu) Server at example.com Port 443</address></body></html>`;
    expect(parseListing(html, 'https://example.com/pub/')).toEqual([
      { url: 'https://example.com/pub/iso/', name: 'iso', dir: true, size: -1 },
      { url: 'https://example.com/pub/backup%202024.tar.gz', name: 'backup 2024.tar.gz', dir: false, size: Math.round(1.5 * 1024 ** 3) },
      { url: 'https://example.com/pub/notes.txt', name: 'notes.txt', dir: false, size: 812 },
    ]);
  });

  it('reads the plain <pre> pages of Apache and nginx', () => {
    const apache = `<h1>Index of /files</h1><pre><img src="/icons/blank.gif" alt="Icon "> <a href="?C=N;O=D">Name</a>   <a href="?C=M;O=A">Last modified</a>   <a href="?C=S;O=A">Size</a>  <a href="?C=D;O=A">Description</a><hr><img src="/icons/back.gif" alt="[PARENTDIR]"> <a href="/">Parent Directory</a>     -
<img src="/icons/folder.gif" alt="[DIR]"> <a href="old/">old/</a>                    2023-11-05 12:00    -
<img src="/icons/unknown.gif" alt="[   ]"> <a href="a.bin">a.bin</a>                   2023-11-05 12:00   12M
<hr></pre>`;
    expect(parseListing(apache, 'http://host/files/')).toEqual([
      { url: 'http://host/files/old/', name: 'old', dir: true, size: -1 },
      { url: 'http://host/files/a.bin', name: 'a.bin', dir: false, size: 12 * 1024 ** 2 },
    ]);

    const nginx = `<html><head><title>Index of /dl/</title></head><body><h1>Index of /dl/</h1><hr><pre><a href="../">../</a>
<a href="sub%20dir/">sub dir/</a>                                           01-Jan-2024 10:00                   -
<a href="movie.mkv">movie.mkv</a>                                          01-Jan-2024 10:00          1073741824
<a href="a%26b.txt">a&amp;b.txt</a>                                            01-Jan-2024 10:00                  17
</pre><hr></body></html>`;
    expect(parseListing(nginx, 'http://host/dl/')).toEqual([
      { url: 'http://host/dl/sub%20dir/', name: 'sub dir', dir: true, size: -1 },
      { url: 'http://host/dl/movie.mkv', name: 'movie.mkv', dir: false, size: 1073741824 },
      { url: 'http://host/dl/a%26b.txt', name: 'a&b.txt', dir: false, size: 17 },
    ]);
  });

  it('reads pages with absolute links (IIS, Python http.server, Caddy)', () => {
    const iis = `<html><head><title>host - /share/</title></head><body><H1>host - /share/</H1><hr><pre><A HREF="/">[To Parent Directory]</A><br><br> 3/1/2024  9:15 AM        &lt;dir&gt; <A HREF="/share/Docs/">Docs</A><br> 3/1/2024  9:15 AM      1048576 <A HREF="/share/setup.exe">setup.exe</A><br></pre><hr></body></html>`;
    expect(names(iis, 'http://host/share/')).toEqual(['Docs/', 'setup.exe']);

    const python = `<!DOCTYPE HTML><html><body><h1>Directory listing for /</h1><hr><ul><li><a href="data/">data/</a></li><li><a href="x.csv">x.csv</a></li></ul><hr></body></html>`;
    expect(names(python, 'http://localhost:8000/')).toEqual(['data/', 'x.csv']);

    const caddy = `<table><tr><td><a href="./photos/"><span>photos</span></a></td><td>—</td></tr><tr><td><a href="./clip.mp4"><span>clip.mp4</span></a></td><td data-order="2048">2.0 KiB</td></tr></table>`;
    expect(parseListing(caddy, 'https://host/media/')).toEqual([
      { url: 'https://host/media/photos/', name: 'photos', dir: true, size: -1 },
      { url: 'https://host/media/clip.mp4', name: 'clip.mp4', dir: false, size: 2048 },
    ]);
  });

  it('keeps only what lies directly below the folder', () => {
    const html = `<a href="https://other.example/x.zip">elsewhere</a> <a href="/pub/">self</a> <a href="/pub/deep/er/file.bin">too deep</a>
<a href="/other/file.bin">sibling</a> <a href="#top">top</a> <a href="mailto:a@b.c">mail</a> <a href="javascript:void(0)">js</a>
<a href="one.bin">one</a> <a href="one.bin">again</a> <a href="./two.bin?download=1">two</a> <a href="../">up</a> <a href="/pub/three.bin#frag">three</a>`;
    expect(parseListing(html, 'https://example.com/pub/').map((e) => e.url)).toEqual(['https://example.com/pub/one.bin', 'https://example.com/pub/two.bin?download=1', 'https://example.com/pub/three.bin']);
  });

  it('understands a folder link without the closing slash and a <base> tag', () => {
    // Absolute links below the address: the address is the folder.
    expect(names('<a href="/pub/a.bin">a</a>', 'https://example.com/pub')).toEqual(['a.bin']);
    // Relative links on a page inside a folder: its neighbours are listed.
    expect(names('<a href="a.bin">a</a><a href="b/">b</a>', 'https://example.com/pub/index.html')).toEqual(['a.bin', 'b/']);
    expect(names('<base href="https://example.com/files/"><a href="a.bin">a</a>', 'https://example.com/files/')).toEqual(['a.bin']);
  });

  it('returns nothing for a page without usable links or a broken address', () => {
    expect(parseListing('<p>hello</p>', 'https://example.com/')).toEqual([]);
    expect(parseListing('<a href="x">x</a>', 'not a url')).toEqual([]);
  });
});

describe('sizeFromListingText', () => {
  it('finds the size next to dates and times', () => {
    expect(sizeFromListingText('2024-03-01 09:15   1.5G')).toBe(Math.round(1.5 * 1024 ** 3));
    expect(sizeFromListingText('01-Jan-2024 10:00          1073741824')).toBe(1073741824);
    expect(sizeFromListingText(' 2024-03-01 09:15  812 ')).toBe(812);
    expect(sizeFromListingText('Mar 1, 2024 09:15:10 AM  3,5 MB')).toBe(Math.round(3.5 * 1024 ** 2));
    expect(sizeFromListingText('20 KiB  2024-03-01')).toBe(20 * 1024);
    expect(sizeFromListingText('512 bytes')).toBe(512);
  });

  it('gives -1 when there is none', () => {
    expect(sizeFromListingText('2024-03-01 09:15  - ')).toBe(-1);
    expect(sizeFromListingText('')).toBe(-1);
    expect(sizeFromListingText('—')).toBe(-1);
  });
});

describe('listingFilter', () => {
  const f = (dir: string, name: string) => ({ dir, name });

  it('lets everything through without patterns', () => {
    expect(listingFilter('', '')(f('', 'a.zip'))).toBe(true);
  });

  it('matches names, extensions, words and paths', () => {
    const only = listingFilter('*.zip, .iso', '');
    expect(only(f('', 'a.ZIP'))).toBe(true);
    expect(only(f('sub', 'disk.iso'))).toBe(true);
    expect(only(f('', 'a.txt'))).toBe(false);

    const skip = listingFilter('', 'thumbs/*; sample');
    expect(skip(f('thumbs', 'a.jpg'))).toBe(false);
    expect(skip(f('', 'movie-sample.mkv'))).toBe(false);
    expect(skip(f('photos', 'a.jpg'))).toBe(true);

    const both = listingFilter('docs/*', '*.tmp');
    expect(both(f('docs', 'a.pdf'))).toBe(true);
    expect(both(f('docs', 'a.tmp'))).toBe(false);
    expect(both(f('src', 'a.pdf'))).toBe(false);
  });
});

describe('folderNameFromUrl', () => {
  it('uses the last folder of the address, or the host', () => {
    expect(folderNameFromUrl('https://example.com/pub/My%20Files/')).toBe('My Files');
    expect(folderNameFromUrl('https://example.com/pub/iso')).toBe('iso');
    expect(folderNameFromUrl('https://example.com/')).toBe('example.com');
    expect(folderNameFromUrl('nonsense')).toBe('folder');
  });
});
