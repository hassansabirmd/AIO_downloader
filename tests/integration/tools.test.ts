import { describe, expect, it } from 'vitest';
import * as tools from './tools';

// Fetches the external tools once so later suites can rely on the cache.
describe('external tools', () => {
  it('finds 7za and ffmpeg', () => {
    expect(tools.sevenZip()).toBeTruthy();
    expect(tools.ffmpeg()).toBeTruthy();
  });
  it('provides yt-dlp', () => {
    expect(tools.ytdlp()).toBeTruthy();
  });
  it('provides rclone', () => {
    expect(tools.rclone()).toBeTruthy();
  });
});
