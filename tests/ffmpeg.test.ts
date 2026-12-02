import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ffmpegHttpStatus, resolveFfmpegPath } from '../src/main/downloader';

describe('bundled FFmpeg', () => {
  it('extracts structured media HTTP errors for URL refresh', () => {
    expect(ffmpegHttpStatus('Server returned 403 Forbidden')).toBe(403);
    expect(ffmpegHttpStatus('HTTP error 404 Not Found')).toBe(404);
    expect(ffmpegHttpStatus('Invalid argument')).toBeNull();
  });

  it('starts and supports the MP3 encoder', () => {
    const executable = resolveFfmpegPath();
    expect(existsSync(executable)).toBe(true);
    const result = spawnSync(executable, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 20_000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('libmp3lame');
  }, 25_000);
});
