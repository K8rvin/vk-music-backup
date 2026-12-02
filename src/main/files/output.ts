import path from 'node:path';
import type { Playlist, ScanIssue, ScanResult, Track } from '../vk/models';
import { csvCell, writeFileAtomic } from './atomic';
import type { BackupManifest } from './manifest';
import { sanitizeFileComponent, uniqueFileName } from './names';

export async function writePlaylists(
  outputDir: string,
  manifest: BackupManifest,
  libraryTrackKeys: string[],
  playlists: Playlist[],
): Promise<void> {
  const used = new Set<string>();
  const all = [{ title: 'Моя музыка', trackKeys: libraryTrackKeys }, ...playlists];

  for (const playlist of all) {
    const fileName = uniqueFileName(
      sanitizeFileComponent(playlist.title, 'Плейлист'),
      '.m3u8',
      'id' in playlist ? `${playlist.ownerId}_${playlist.id}` : 'library',
      used,
    );
    const lines = ['#EXTM3U'];
    for (const key of playlist.trackKeys) {
      const record = manifest.tracks[key];
      if (!record || record.status !== 'done') continue;
      const artist = record.artist.replace(/[\r\n]+/g, ' ');
      const title = record.title.replace(/[\r\n]+/g, ' ');
      lines.push(`#EXTINF:${Math.round(record.duration)},${artist} - ${title}`);
      lines.push(`../tracks/${record.fileName.replace(/\\/g, '/')}`);
    }
    await writeFileAtomic(path.join(outputDir, 'playlists', fileName), `\uFEFF${lines.join('\r\n')}\r\n`);
  }
}

export async function writeErrorReport(
  outputDir: string,
  manifest: BackupManifest,
  scanIssues: ScanIssue[],
): Promise<void> {
  const rows = ['sep=,', ['ID', 'Исполнитель', 'Название', 'Ошибка'].map(csvCell).join(',')];
  const reported = new Set<string>();

  for (const issue of scanIssues) {
    reported.add(`${issue.trackKey}:${issue.reason}`);
    rows.push([issue.trackKey, issue.artist, issue.title, issue.reason].map(csvCell).join(','));
  }
  for (const record of Object.values(manifest.tracks)) {
    if (record.status !== 'error') continue;
    const reason = record.error ?? 'Неизвестная ошибка';
    if (reported.has(`${record.key}:${reason}`)) continue;
    rows.push([record.key, record.artist, record.title, reason].map(csvCell).join(','));
  }

  await writeFileAtomic(path.join(outputDir, 'errors.csv'), `\uFEFF${rows.join('\r\n')}\r\n`);
}

export async function writeUnavailableReport(
  outputDir: string,
  scan: ScanResult,
  manifest: BackupManifest,
): Promise<void> {
  const sources = new Map<string, string[]>();
  const addSource = (key: string, title: string) => {
    const values = sources.get(key) ?? [];
    if (!values.includes(title)) values.push(title);
    sources.set(key, values);
  };
  for (const key of scan.libraryTrackKeys) addSource(key, 'Моя музыка');
  for (const playlist of scan.playlists) {
    for (const key of playlist.trackKeys) addSource(key, playlist.title);
  }

  const rows = ['sep=,', ['ID', 'Исполнитель', 'Название', 'Длительность, сек', 'Причина', 'Разделы', 'Ссылка'].map(csvCell).join(',')];
  for (const track of scan.tracks) {
    const record = manifest.tracks[track.key];
    if (track.sourceUrl) continue;
    if (!track.unavailableReason && record?.status !== 'unavailable') continue;
    const reason = track.unavailableReason ?? record?.error ?? 'VK не предоставляет аудиопоток';
    rows.push([
      track.key,
      track.artist,
      track.title,
      Math.round(track.duration),
      reason,
      (sources.get(track.key) ?? []).join(' | '),
      `https://vk.ru/audio${track.key}`,
    ].map(csvCell).join(','));
  }
  await writeFileAtomic(path.join(outputDir, 'unavailable.csv'), `\uFEFF${rows.join('\r\n')}\r\n`);
}

export async function writeScanReport(outputDir: string, scan: ScanResult): Promise<void> {
  const trackByKey = new Map(scan.tracks.map((track) => [track.key, track]));
  const unavailableRecords = scan.tracks.filter((track) => track.unavailableReason).length;
  const baseStats = scan.stats ?? {
    libraryRecords: scan.libraryTrackKeys.length,
    totalRecords: scan.tracks.length,
    uniqueRecords: scan.tracks.length,
    availableRecords: scan.tracks.length - unavailableRecords,
    unavailableRecords,
    duplicateRecords: 0,
    playlistsFound: scan.playlists.length,
    playlistsFailed: scan.playlists.filter((playlist) => playlist.error).length,
  };
  const stats = {
    ...baseStats,
    uniqueRecords: scan.tracks.length,
    availableRecords: scan.tracks.length - unavailableRecords,
    unavailableRecords,
  };
  const report = {
    generatedAt: new Date().toISOString(),
    accountId: scan.accountId,
    stats,
    library: {
      recordCount: stats.libraryRecords,
      uniqueTrackCount: scan.libraryTrackKeys.length,
    },
    playlists: scan.playlists.map((playlist) => ({
      ownerId: playlist.ownerId,
      id: playlist.id,
      title: playlist.title,
      recordCount: playlist.recordCount ?? playlist.trackKeys.length,
      uniqueTrackCount: playlist.trackKeys.length,
      newTrackCount: playlist.newTrackCount ?? playlist.trackKeys.length,
      duplicateCount: playlist.duplicateCount ?? 0,
      unavailableCount: playlist.trackKeys.filter((key) => trackByKey.get(key)?.unavailableReason).length,
      error: playlist.error ?? null,
    })),
  };
  await writeFileAtomic(path.join(outputDir, 'scan-report.json'), JSON.stringify(report, null, 2));
}

export function publicTrack(track: Track) {
  return {
    key: track.key,
    artist: track.artist,
    title: track.title,
    duration: track.duration,
  };
}
