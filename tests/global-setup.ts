// Runs once before the test files start. Fetches the external tools that are not on PATH
// (yt-dlp, rclone; aria2c on Windows) into tests/.tmp/bin, so the test files, which run in
// parallel processes, find them there instead of each downloading its own copy.
import { aria2c, ffmpeg, ffprobe, python, rclone, ytdlp } from './integration/tools';

export default function setup(): void {
  const tools: Record<string, string> = {};
  for (const [name, find] of Object.entries({ 'yt-dlp': ytdlp, rclone, aria2c, ffmpeg, ffprobe, python })) {
    try {
      tools[name] = find();
    } catch (e) {
      tools[name] = '';
      console.warn(`tools: ${name} could not be prepared: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const missing = Object.keys(tools).filter((n) => !tools[n]);
  console.log(`tools: ${Object.entries(tools).map(([n, p]) => `${n}=${p ? 'yes' : 'NO'}`).join(' ')}`);
  if (missing.length) console.warn(`tools: tests that need ${missing.join(', ')} are skipped`);
}
