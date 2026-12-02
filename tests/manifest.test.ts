import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureOutputDirectories, loadManifest, saveManifest, trackPath } from '../src/main/files/manifest';
import { writeErrorReport, writePlaylists } from '../src/main/files/output';
import { csvCell } from '../src/main/files/atomic';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-music-backup-'));
  directories.push(directory);
  return directory;
}

describe('manifest and output files', () => {
  it('neutralizes spreadsheet formulas in track metadata', () => {
    expect(csvCell('=HYPERLINK("bad")')).toBe('"\'=HYPERLINK(""bad"")"');
    expect(csvCell('  =1+1')).toBe('"\'  =1+1"');
    expect(csvCell('Обычный текст')).toBe('"Обычный текст"');
  });

  it('persists completed files and restores them after restart', async () => {
    const output = await temporaryDirectory();
    await ensureOutputDirectories(output);
    const manifest = await loadManifest(output, 123);
    manifest.tracks['123_1'] = {
      key: '123_1', artist: 'Artist', title: 'Title', duration: 100,
      fileName: 'Artist - Title.mp3', status: 'done', bytes: 1234,
    };
    await saveManifest(output, manifest);
    const restored = await loadManifest(output, 123);
    expect(restored.tracks['123_1'].status).toBe('done');
    expect(trackPath(output, restored.tracks['123_1'])).toBe(path.join(output, 'tracks', 'Artist - Title.mp3'));
  });

  it('writes relative M3U8 playlists and UTF-8 error reports', async () => {
    const output = await temporaryDirectory();
    await ensureOutputDirectories(output);
    const manifest = await loadManifest(output, 123);
    manifest.tracks['123_1'] = {
      key: '123_1', artist: 'Кино', title: 'Трек', duration: 215,
      fileName: 'Кино - Трек.mp3', status: 'done', bytes: 100,
    };
    await writePlaylists(output, manifest, ['123_1'], [{
      ownerId: 123, id: 7, title: 'Дорога', artist: '', accessHash: null, trackKeys: ['123_1'],
    }]);
    await writeErrorReport(output, manifest, [{
      trackKey: '123_2', artist: 'Artist', title: 'Missing', reason: 'HTTP 404',
    }]);

    const playlist = await readFile(path.join(output, 'playlists', 'Дорога.m3u8'), 'utf8');
    expect(playlist).toContain('../tracks/Кино - Трек.mp3');
    expect(playlist).toContain('#EXTINF:215,Кино - Трек');
    expect(await readFile(path.join(output, 'errors.csv'), 'utf8')).toContain('HTTP 404');
  });

  it('refuses to overwrite another account archive', async () => {
    const output = await temporaryDirectory();
    const manifest = await loadManifest(output, 123);
    await saveManifest(output, manifest);
    await expect(loadManifest(output, 456)).rejects.toThrow('другого VK-аккаунта');
    expect(JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8')).accountId).toBe(123);
  });
});
