import * as path from 'node:path';
import type { SelfUpdateKind } from '@shared/types';

/**
 * How a copy of the app can update itself:
 * - installer: installed with the Windows setup (NSIS), which electron-updater runs again;
 * - appimage: started from an AppImage (the runtime sets $APPIMAGE), whose file is replaced;
 * - deb: installed from the .deb package (electron-builder leaves resources/package-type),
 *   installed again with dpkg through pkexec, which asks for an administrator password;
 * - '': portable zip, unpacked folder or development build, which only link to the release.
 */
export function selfUpdateKind(opts: { platform: NodeJS.Platform; packaged: boolean; portable: boolean; appImage?: string; packageType?: string }): SelfUpdateKind {
  if (!opts.packaged || opts.portable) return '';
  if (opts.platform === 'win32') return 'installer';
  if (opts.platform !== 'linux') return '';
  // An AppImage counts as one even if a package-type file was packed into it by mistake.
  if (opts.appImage && path.isAbsolute(opts.appImage)) return 'appimage';
  if (opts.packageType?.trim() === 'deb') return 'deb';
  return '';
}
