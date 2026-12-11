import { describe, expect, it } from 'vitest';
import { selfUpdateKind } from '../../src/main/app/update-kind';

describe('how a copy of the app updates itself', () => {
  const base = { packaged: true, portable: false } as const;

  it('runs the setup again on Windows, except for the portable zip and development', () => {
    expect(selfUpdateKind({ ...base, platform: 'win32' })).toBe('installer');
    expect(selfUpdateKind({ ...base, platform: 'win32', portable: true })).toBe('');
    expect(selfUpdateKind({ ...base, platform: 'win32', packaged: false })).toBe('');
  });

  it('replaces the AppImage or installs the .deb on Linux', () => {
    expect(selfUpdateKind({ ...base, platform: 'linux', appImage: '/home/u/Apps/AIO-Downloader-0.3.0-x86_64.AppImage' })).toBe('appimage');
    expect(selfUpdateKind({ ...base, platform: 'linux', packageType: 'deb\n' })).toBe('deb');
    // An AppImage stays one, also if the package-type file of the .deb build got into it.
    expect(selfUpdateKind({ ...base, platform: 'linux', appImage: '/tmp/x.AppImage', packageType: 'deb' })).toBe('appimage');
  });

  it('cannot update an unpacked folder, other packages or development builds on Linux', () => {
    expect(selfUpdateKind({ ...base, platform: 'linux' })).toBe('');
    expect(selfUpdateKind({ ...base, platform: 'linux', packageType: 'rpm' })).toBe('');
    expect(selfUpdateKind({ ...base, platform: 'linux', appImage: 'relative.AppImage' })).toBe('');
    expect(selfUpdateKind({ ...base, platform: 'linux', packaged: false, appImage: '/tmp/x.AppImage' })).toBe('');
    expect(selfUpdateKind({ ...base, platform: 'darwin' })).toBe('');
  });

  it('can create the updater classes it chooses (there is no named autoUpdater export)', async () => {
    // A dynamic import of electron-updater exposes the classes, while "autoUpdater" is only a
    // property of the default export. Versions up to 0.2.0 destructured autoUpdater and could
    // not download updates.
    const lib = await import('electron-updater');
    for (const name of ['NsisUpdater', 'AppImageUpdater', 'DebUpdater'] as const) expect(typeof lib[name]).toBe('function');
  });
});
