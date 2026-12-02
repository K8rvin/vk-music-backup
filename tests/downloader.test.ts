import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadService, resolveFfmpegPath } from '../src/main/downloader';
import type { VkWebClient } from '../src/main/vk/client';
import type { ScanResult, Track } from '../src/main/vk/models';
import { OperationControl } from '../src/main/operation-control';

const directories: string[] = [];
afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const events = {
  onMessage: () => undefined,
  onTrackStart: () => undefined,
  onTrackBytes: () => undefined,
  onTrackFinished: () => undefined,
  onProgress: () => undefined,
};

describe('DownloadService', () => {
  it('downloads real MP3, preserves unrelated files and resumes', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-downloader-'));
    directories.push(directory);
    const source = path.join(directory, 'source.mp3');
    const generated = spawnSync(resolveFfmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=0.2',
      '-codec:a', 'libmp3lame', source,
    ], { timeout: 20_000 });
    expect(generated.status).toBe(0);

    const output = path.join(directory, 'output');
    await mkdir(path.join(output, 'tracks'), { recursive: true });
    const unrelated = path.join(output, 'tracks', 'Artist - Title.mp3');
    await writeFile(unrelated, 'do not overwrite');

    const track: Track = {
      ownerId: 123, id: 1, key: '123_1', actionHash: 'a', urlHash: 'u',
      artist: 'Artist', title: 'Title', duration: 1,
      sourceUrl: 'https://audio.example/test.mp3', directUrl: 'https://audio.example/test.mp3', coverUrl: null,
    };
    const scan: ScanResult = {
      accountId: 123, tracks: [track], libraryTrackKeys: [track.key], playlists: [], issues: [],
    };
    const client = {
      fetchMedia: async () => {
        const info = await stat(source);
        return new Response(Readable.toWeb(createReadStream(source)) as ReadableStream, {
          headers: { 'content-type': 'audio/mpeg', 'content-length': String(info.size) },
        });
      },
    } as unknown as VkWebClient;

    const first = await new DownloadService(client).download(scan, output, 'https://vk.ru/id123', new OperationControl(), events);
    expect(first).toMatchObject({ downloaded: 1, skipped: 0, failed: 0 });
    expect(await readFile(unrelated, 'utf8')).toBe('do not overwrite');
    const downloaded = path.join(output, 'tracks', 'Artist - Title [123_1].mp3');
    expect((await stat(downloaded)).size).toBeGreaterThan(100);

    const second = await new DownloadService(client).download(scan, output, 'https://vk.ru/id123', new OperationControl(), events);
    expect(second).toMatchObject({ downloaded: 0, skipped: 1, failed: 0 });

    await writeFile(downloaded, 'changed by user');
    const third = await new DownloadService(client).download(scan, output, 'https://vk.ru/id123', new OperationControl(), events);
    expect(third).toMatchObject({ downloaded: 1, skipped: 0, failed: 0 });
    expect(await readFile(downloaded, 'utf8')).toBe('changed by user');
    expect((await stat(path.join(output, 'tracks', 'Artist - Title [123_1-2].mp3'))).size).toBeGreaterThan(100);

    await expect(new DownloadService(client).download(
      { ...scan, accountId: 456 }, output, 'https://vk.ru/id456', new OperationControl(), events,
    )).rejects.toThrow('другого VK-аккаунта');
    const storedManifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    expect(storedManifest.accountId).toBe(123);
  }, 30_000);

  it('prepares URLs in batches of 100 with a smaller final batch', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-batches-'));
    directories.push(directory);
    const source = path.join(directory, 'source.mp3');
    const generated = spawnSync(resolveFfmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=0.1',
      '-codec:a', 'libmp3lame', source,
    ], { timeout: 20_000 });
    expect(generated.status).toBe(0);

    const tracks: Track[] = Array.from({ length: 205 }, (_, index) => ({
      ownerId: 123, id: index + 1, key: `123_${index + 1}`, actionHash: 'a', urlHash: 'u',
      artist: 'Artist', title: `Title ${index + 1}`, duration: 1,
      sourceUrl: '', directUrl: '', coverUrl: null,
    }));
    const batchCalls: number[] = [];
    const client = {
      loadTracks: async (references: Track[]) => {
        batchCalls.push(references.length);
        return references.map((track) => ({
          ...track,
          sourceUrl: `https://audio.example/${track.id}.mp3`,
          directUrl: `https://audio.example/${track.id}.mp3`,
        }));
      },
      fetchMedia: async () => {
        const info = await stat(source);
        return new Response(Readable.toWeb(createReadStream(source)) as ReadableStream, {
          headers: { 'content-type': 'audio/mpeg', 'content-length': String(info.size) },
        });
      },
    } as unknown as VkWebClient;
    const scan: ScanResult = {
      accountId: 123, tracks, libraryTrackKeys: tracks.map((track) => track.key), playlists: [], issues: [],
    };
    const output = path.join(directory, 'output');
    const summary = await new DownloadService(client).download(scan, output, 'https://vk.ru/id123', new OperationControl(), events);

    expect(batchCalls).toEqual([100, 100, 5]);
    expect(summary).toMatchObject({ processed: 205, downloaded: 205, failed: 0 });
  }, 60_000);

  it('reports unavailable tracks without resolving or downloading them', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-unavailable-'));
    directories.push(directory);
    const source = path.join(directory, 'source.mp3');
    const generated = spawnSync(resolveFfmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=0.1',
      '-codec:a', 'libmp3lame', source,
    ], { timeout: 20_000 });
    expect(generated.status).toBe(0);

    const unavailable: Track = {
      ownerId: -200, id: 1, key: '-200_1', actionHash: '', urlHash: '',
      artist: 'Grey Artist', title: 'Grey Song', duration: 237,
      sourceUrl: '', directUrl: '', coverUrl: null,
    };
    const available: Track = {
      ownerId: 123, id: 2, key: '123_2', actionHash: 'a', urlHash: 'u',
      artist: 'Artist', title: 'Available', duration: 1,
      sourceUrl: 'https://audio.example/2.mp3', directUrl: 'https://audio.example/2.mp3', coverUrl: null,
    };
    let loadCalls = 0;
    const client = {
      loadTracks: async (references: Track[]) => {
        loadCalls += references.length;
        return references;
      },
      fetchMedia: async () => {
        const info = await stat(source);
        return new Response(Readable.toWeb(createReadStream(source)) as ReadableStream, {
          headers: { 'content-type': 'audio/mpeg', 'content-length': String(info.size) },
        });
      },
    } as unknown as VkWebClient;
    const scan: ScanResult = {
      accountId: 123,
      tracks: [unavailable, available],
      libraryTrackKeys: ['-200_1', '123_2'],
      playlists: [],
      issues: [],
      stats: {
        libraryRecords: 2, totalRecords: 2, uniqueRecords: 2, availableRecords: 1,
        unavailableRecords: 1, duplicateRecords: 0, playlistsFound: 0, playlistsFailed: 0,
      },
    };
    const output = path.join(directory, 'output');
    const summary = await new DownloadService(client).download(scan, output, 'https://vk.ru/id123', new OperationControl(), events);

    expect(loadCalls).toBe(0);
    expect(summary).toMatchObject({ processed: 2, downloaded: 1, unavailable: 1, failed: 0 });
    const stored = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    expect(stored.tracks['-200_1'].status).toBe('unavailable');
    expect(await readFile(path.join(output, 'unavailable.csv'), 'utf8')).toContain('Grey Song');
    const scanReport = JSON.parse(await readFile(path.join(output, 'scan-report.json'), 'utf8'));
    expect(scanReport.stats).toMatchObject({ uniqueRecords: 2, availableRecords: 1, unavailableRecords: 1 });
  }, 60_000);
});
