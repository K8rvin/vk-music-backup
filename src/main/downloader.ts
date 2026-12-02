import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ffmpegStatic from 'ffmpeg-static';
import { MediaHttpError, type VkWebClient } from './vk/client';
import type { ScanResult, Track } from './vk/models';
import { canResolveAudioReference } from './vk/parser';
import { OperationControl } from './operation-control';
import { OperationCancelledError, publicError, sanitizePublicMessage, UserFacingError } from './errors';
import { ensureOutputDirectories, existingFileSize, loadManifest, saveManifest, trackPath, type BackupManifest, type ManifestTrack } from './files/manifest';
import { trackBaseName, uniqueFileName } from './files/names';
import { writeErrorReport, writePlaylists, writeScanReport, writeUnavailableReport } from './files/output';
import type { DownloadSummary, TrackStatus } from '../shared/contracts';

const PARALLEL_DOWNLOADS = 2;
const PREPARE_BATCH_SIZE = 100;
const MAX_TRACK_ATTEMPTS = 3;

export interface BatchProgress extends DownloadSummary {
  processed: number;
  total: number;
}

export interface DownloaderEvents {
  onMessage(message: string): void;
  onTrackStart(track: Track): void;
  onTrackBytes(track: Track, received: number, total: number): void;
  onTrackFinished(track: Track, status: TrackStatus, error?: string): void;
  onProgress(progress: BatchProgress): void;
}

export class DownloadService {
  constructor(private readonly client: VkWebClient) {}

  async download(
    scan: ScanResult,
    outputDir: string,
    profileUrl: string,
    control: OperationControl,
    events: DownloaderEvents,
  ): Promise<DownloadSummary> {
    await ensureOutputDirectories(outputDir);
    const manifest = await loadManifest(outputDir, scan.accountId);
    manifest.accountId = scan.accountId;
    manifest.profileUrl = profileUrl;
    const filesOnDisk = await readdir(path.join(outputDir, 'tracks'), { withFileTypes: true });
    const occupied = this.allocateFileNames(scan.tracks, manifest, filesOnDisk.filter((entry) => entry.isFile()).map((entry) => entry.name));

    let saveQueue: Promise<void> = Promise.resolve();
    let persistenceError: unknown = null;
    const persist = (): Promise<void> => {
      saveQueue = saveQueue.then(async () => {
        if (persistenceError) return;
        try {
          await saveManifest(outputDir, manifest);
        } catch (error) {
          persistenceError = error;
        }
      });
      return saveQueue.then(() => {
        if (persistenceError) throw persistenceError;
      });
    };
    await persist();
    await writeScanReport(outputDir, scan);
    await writeUnavailableReport(outputDir, scan, manifest);

    const summary: BatchProgress = {
      processed: 0,
      total: scan.tracks.length,
      downloaded: 0,
      skipped: 0,
      failed: 0,
      unavailable: 0,
    };
    let nextIndex = 0;
    let activeBatchEnd = 0;

    const worker = async () => {
      while (true) {
        if (persistenceError) throw persistenceError;
        await control.checkpoint();
        const index = nextIndex;
        nextIndex += 1;
        if (index >= activeBatchEnd) return;
        const track = scan.tracks[index];
        const record = manifest.tracks[track.key];
        let destination = trackPath(outputDir, record);

        const existingBytes = await existingFileSize(destination);
        if (record.status === 'done' && record.bytes > 0 && existingBytes === record.bytes) {
          summary.skipped += 1;
          summary.processed += 1;
          events.onTrackFinished(track, 'skipped');
          await persist();
          this.reportProgress(events, summary);
          continue;
        }
        if (track.unavailableReason || !canResolveAudioReference(track)) {
          const reason = track.unavailableReason ?? 'VK не предоставляет параметры загрузки для этой записи';
          track.unavailableReason = reason;
          record.status = 'unavailable';
          record.bytes = 0;
          record.error = reason;
          summary.unavailable += 1;
          summary.processed += 1;
          events.onTrackFinished(track, 'unavailable', reason);
          await persist();
          this.reportProgress(events, summary);
          continue;
        }
        if (existingBytes > 0) {
          record.fileName = uniqueFileName(trackBaseName(track.artist, track.title), '.mp3', track.key, occupied);
          destination = trackPath(outputDir, record);
          record.status = 'pending';
          record.bytes = 0;
        }

        events.onTrackStart(track);
        try {
          const bytes = await this.downloadWithRetries(track, destination, control, events);
          record.status = 'done';
          record.bytes = bytes;
          delete record.error;
          summary.downloaded += 1;
          events.onTrackFinished(track, 'done');
        } catch (error) {
          if (error instanceof OperationCancelledError || control.isCancelled) throw error;
          const message = publicError(error, 'Не удалось скачать трек.');
          record.status = 'error';
          record.bytes = 0;
          record.error = message;
          summary.failed += 1;
          events.onTrackFinished(track, 'error', message);
        }
        summary.processed += 1;
        await persist();
        this.reportProgress(events, summary);
      }
    };

    const prepareBatch = async (start: number, end: number): Promise<void> => {
      const unresolved: Track[] = [];
      for (let index = start; index < end; index += 1) {
        const track = scan.tracks[index];
        const record = manifest.tracks[track.key];
        const size = await existingFileSize(trackPath(outputDir, record));
        const complete = record.status === 'done' && record.bytes > 0 && size === record.bytes;
        if (!complete && !track.sourceUrl && !track.unavailableReason && canResolveAudioReference(track)) {
          unresolved.push(track);
        }
      }
      if (!unresolved.length) return;

      let resolved = 0;
      events.onMessage(`Получение ссылок для пачки ${start + 1}–${end}: 0/${unresolved.length}`);
      const loaded = await this.client.loadTracks(unresolved, control, (count) => {
        resolved += count;
        events.onMessage(`Получение ссылок для пачки ${start + 1}–${end}: ${resolved}/${unresolved.length}`);
      }, (message) => events.onMessage(message));
      const byKey = new Map(loaded.map((track) => [track.key, track]));
      const unresolvedKeys = new Set(unresolved.map((track) => track.key));
      for (let index = start; index < end; index += 1) {
        const track = scan.tracks[index];
        if (!unresolvedKeys.has(track.key)) continue;
        const replacement = byKey.get(track.key);
        if (replacement) {
          scan.tracks[index] = replacement;
        } else {
          track.unavailableReason = 'VK не вернул данные трека или аудиопоток';
        }
      }
      const alreadyResolved = end - start - unresolved.length;
      events.onMessage(`Пачка ${start + 1}–${end}: всего ${end - start}; уже имеют ссылку или скачаны: ${alreadyResolved}; дополнительно получено: ${loaded.length}/${unresolved.length}. Начинаем скачивание.`);
    };

    try {
      for (let start = 0; start < scan.tracks.length; start += PREPARE_BATCH_SIZE) {
        const end = Math.min(start + PREPARE_BATCH_SIZE, scan.tracks.length);
        await control.checkpoint();
        await prepareBatch(start, end);
        nextIndex = start;
        activeBatchEnd = end;
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(PARALLEL_DOWNLOADS, Math.max(1, end - start)) }, worker),
        );
        if (persistenceError) throw persistenceError;
        const cancellation = results.find((result) => result.status === 'rejected');
        if (cancellation) throw cancellation.reason;
        await persist();
        await writeUnavailableReport(outputDir, scan, manifest);
        await writeScanReport(outputDir, scan);
      }

      const failedKeys = new Set(scan.issues.map((issue) => issue.trackKey));
      for (const track of scan.tracks) {
        if (manifest.tracks[track.key]?.status === 'error') failedKeys.add(track.key);
      }
      summary.failed = failedKeys.size;
      this.reportProgress(events, summary);
      if (!scan.skipPlaylists) {
        await writePlaylists(outputDir, manifest, scan.libraryTrackKeys, scan.playlists);
      }
      await writeErrorReport(outputDir, manifest, scan.issues);
      return summary;
    } finally {
      await saveQueue;
      await writeUnavailableReport(outputDir, scan, manifest).catch(() => undefined);
      await writeScanReport(outputDir, scan).catch(() => undefined);
    }
  }

  private allocateFileNames(tracks: Track[], manifest: BackupManifest, filesOnDisk: string[]): Set<string> {
    const used = new Set([
      ...Object.values(manifest.tracks).map((record) => record.fileName.toLocaleLowerCase('ru')),
      ...filesOnDisk.map((fileName) => fileName.toLocaleLowerCase('ru')),
    ]);

    for (const track of tracks) {
      const existing = manifest.tracks[track.key];
      if (existing) {
        existing.artist = track.artist;
        existing.title = track.title;
        existing.duration = track.duration;
        continue;
      }
      const fileName = uniqueFileName(trackBaseName(track.artist, track.title), '.mp3', track.key, used);
      const record: ManifestTrack = {
        key: track.key,
        artist: track.artist,
        title: track.title,
        duration: track.duration,
        fileName,
        status: 'pending',
        bytes: 0,
      };
      manifest.tracks[track.key] = record;
    }
    return used;
  }

  private reportProgress(events: DownloaderEvents, summary: BatchProgress): void {
    events.onProgress({ ...summary });
  }

  private async downloadWithRetries(
    originalTrack: Track,
    destination: string,
    control: OperationControl,
    events: DownloaderEvents,
  ): Promise<number> {
    let track = originalTrack;
    let refreshed = false;
    let lastError: unknown;
    if (!track.sourceUrl) {
      throw new UserFacingError(track.sourceError ?? 'VK не предоставил ссылку на этот трек.');
    }

    for (let attempt = 1; attempt <= MAX_TRACK_ATTEMPTS; attempt += 1) {
      await control.checkpoint();
      try {
        if (!track.sourceUrl) throw new UserFacingError('VK не предоставил ссылку на этот трек.');
        assertHttpsMediaUrl(track.sourceUrl);
        assertHttpsMediaUrl(track.directUrl);
        return await this.transferTrack(track, destination, control, events);
      } catch (error) {
        if (error instanceof OperationCancelledError || control.isCancelled) throw error;
        lastError = error;
        const canRefresh = error instanceof MediaHttpError || /FFmpeg|преобразовать|аудиопоток/i.test(String((error as Error)?.message ?? ''));
        if (canRefresh && !refreshed) {
          refreshed = true;
          events.onMessage('Ссылка устарела, получаем новую…');
          track = await this.client.reloadTrack(track, control);
          attempt -= 1; // Обновление ссылки не расходует одну из полноценных попыток скачивания.
          continue;
        }
        if (attempt < MAX_TRACK_ATTEMPTS) {
          await control.delay(attempt * 1800);
        }
      }
    }

    if (lastError instanceof MediaHttpError) {
      throw new UserFacingError(`Аудиофайл недоступен (HTTP ${lastError.status}).`);
    }
    throw lastError instanceof Error ? lastError : new UserFacingError('Не удалось скачать трек.');
  }

  private async transferTrack(
    track: Track,
    destination: string,
    control: OperationControl,
    events: DownloaderEvents,
  ): Promise<number> {
    const directPart = `${destination}.part`;
    const convertedPart = `${destination}.part.mp3`;
    await Promise.all([rm(directPart, { force: true }), rm(convertedPart, { force: true })]);

    try {
      const directIsHls = track.directUrl.includes('.m3u8') || track.streamType === 'hls' || track.streamType === 'hls_ts';
      if (!directIsHls) {
        try {
          await this.downloadDirect(track.directUrl, directPart, control, events, track);
          if (await isMp3File(directPart)) {
            await rename(directPart, destination);
            return (await stat(destination)).size;
          }
          await this.runFfmpeg(directPart, convertedPart, track, control, false);
          await rename(convertedPart, destination);
          return (await stat(destination)).size;
        } catch (error) {
          if (error instanceof OperationCancelledError || control.isCancelled) throw error;
          if (track.sourceUrl === track.directUrl) throw error;
          events.onMessage('Прямая ссылка не сработала, используем исходный аудиопоток…');
        }
      }

      await rm(convertedPart, { force: true });
      const conversionSource = directIsHls ? track.directUrl : track.sourceUrl;
      await this.runFfmpeg(conversionSource, convertedPart, track, control, true);
      await rename(convertedPart, destination);
      return (await stat(destination)).size;
    } finally {
      await Promise.all([
        rm(directPart, { force: true }).catch(() => undefined),
        rm(convertedPart, { force: true }).catch(() => undefined),
      ]);
    }
  }

  private async downloadDirect(
    url: string,
    destination: string,
    control: OperationControl,
    events: DownloaderEvents,
    track: Track,
  ): Promise<void> {
    const response = await this.client.fetchMedia(url, control.signal);
    if (!response.body) throw new UserFacingError('VK вернул пустой аудиофайл.');
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    source.on('data', (chunk: Buffer) => {
      received += chunk.length;
      events.onTrackBytes(track, received, total);
    });
    await pipeline(source, createWriteStream(destination, { flags: 'w' }), { signal: control.signal });
    if (!received) throw new UserFacingError('Скачан пустой файл.');
    if (total > 0 && received !== total) {
      throw new UserFacingError('Аудиофайл скачан не полностью. Будет выполнена повторная попытка.');
    }
  }

  private async runFfmpeg(
    source: string,
    destination: string,
    track: Track,
    control: OperationControl,
    remote: boolean,
  ): Promise<void> {
    const executable = resolveFfmpegPath();
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];

    if (remote) {
      const headers = await this.client.mediaHeaders(source);
      args.push(
        '-protocol_whitelist', 'http,https,tcp,tls,crypto',
        '-rw_timeout', '20000000',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-user_agent', headers['User-Agent'],
        '-headers', `Referer: https://vk.ru/\r\nAccept: audio/*,*/*;q=0.8\r\n`,
      );
      if (headers.Cookie) args.push('-cookies', headers.Cookie);
    }

    args.push(
      '-i', source,
      '-map', '0:a:0',
      '-vn',
      '-codec:a', 'libmp3lame',
      '-b:a', '192k',
      '-id3v2_version', '3',
      '-metadata', `artist=${track.artist}`,
      '-metadata', `title=${track.title}`,
      destination,
    );

    await spawnToCompletion(executable, args, control.signal);
    const output = await stat(destination).catch(() => null);
    if (!output?.size) throw new UserFacingError('FFmpeg не создал MP3-файл.');
  }
}

export function resolveFfmpegPath(): string {
  if (!ffmpegStatic) throw new UserFacingError('FFmpeg не найден в комплекте приложения.');
  const unpacked = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
  return unpacked;
}

function assertHttpsMediaUrl(value: string): void {
  try {
    if (new URL(value).protocol !== 'https:') throw new Error('Unsafe protocol');
  } catch {
    throw new UserFacingError('VK вернул некорректную или небезопасную ссылку на аудио.');
  }
}

async function isMp3File(filePath: string): Promise<boolean> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(12);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < 3) return false;
    if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return true;
    return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
  } finally {
    await handle.close();
  }
}

export function ffmpegHttpStatus(stderr: string): number | null {
  const match = /(?:Server returned|HTTP error)\s*(?:HTTP\s*)?(\d{3})\b/i.exec(stderr)
    ?? /HTTP\/\d(?:\.\d)?["\s]+(\d{3})\b/i.exec(stderr);
  if (!match) return null;
  const status = Number(match[1]);
  return status >= 400 && status <= 599 ? status : null;
}

function spawnToCompletion(executable: string, args: string[], signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new OperationCancelledError());
      return;
    }
    const child = spawn(executable, args, { windowsHide: true });
    let stderr = '';
    const onAbort = () => child.kill();
    signal.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-12_000);
    });
    child.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(new UserFacingError('Не удалось запустить FFmpeg.', { cause: error }));
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) {
        reject(new OperationCancelledError());
      } else if (code === 0) {
        resolve();
      } else {
        const httpStatus = ffmpegHttpStatus(stderr);
        if (httpStatus) {
          reject(new MediaHttpError(httpStatus));
          return;
        }
        const detail = sanitizePublicMessage(stderr.trim().split(/\r?\n/).slice(-3).join(' '));
        reject(new UserFacingError(`Не удалось преобразовать аудио в MP3.${detail ? ` ${detail}` : ''}`));
      }
    });
  });
}
