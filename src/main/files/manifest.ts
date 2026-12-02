import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { UserFacingError } from '../errors';
import type { Track } from '../vk/models';
import { writeFileAtomic } from './atomic';

export interface ManifestTrack {
  key: string;
  artist: string;
  title: string;
  duration: number;
  fileName: string;
  status: 'pending' | 'done' | 'error' | 'unavailable';
  bytes: number;
  error?: string;
}

export interface BackupManifest {
  version: 1;
  accountId: number;
  profileUrl: string;
  updatedAt: string;
  tracks: Record<string, ManifestTrack>;
}

export function emptyManifest(accountId: number, profileUrl: string): BackupManifest {
  return {
    version: 1,
    accountId,
    profileUrl,
    updatedAt: new Date().toISOString(),
    tracks: {},
  };
}

export async function loadManifest(outputDir: string, accountId: number): Promise<BackupManifest> {
  const filePath = manifestPath(outputDir);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyManifest(accountId, '');
    throw new UserFacingError('Не удалось прочитать manifest.json в папке назначения.', { cause: error });
  }

  let parsed: BackupManifest;
  try {
    parsed = JSON.parse(text) as BackupManifest;
  } catch (error) {
    return throwCorruptManifest(filePath, error);
  }
  if (parsed.version !== 1 || !parsed.tracks || typeof parsed.tracks !== 'object') {
    return throwCorruptManifest(filePath, new Error('Unsupported manifest'));
  }
  if (parsed.accountId !== accountId) {
    throw new UserFacingError('В этой папке уже есть архив другого VK-аккаунта. Выберите отдельную пустую папку, чтобы не смешивать файлы и manifest.');
  }
  for (const [key, track] of Object.entries(parsed.tracks)) {
    if (!track || track.fileName !== path.basename(track.fileName) || track.key !== key) {
      delete parsed.tracks[key];
    }
  }
  return parsed;
}

async function throwCorruptManifest(filePath: string, cause: unknown): Promise<never> {
  const backupPath = `${filePath}.corrupt-${Date.now()}`;
  await rename(filePath, backupPath).catch(() => undefined);
  throw new UserFacingError(
    'Файл manifest.json повреждён. Его копия сохранена отдельно. Повторите запуск, чтобы создать новый manifest, либо восстановите старый.',
    { cause },
  );
}

export async function saveManifest(outputDir: string, manifest: BackupManifest): Promise<void> {
  manifest.updatedAt = new Date().toISOString();
  await writeFileAtomic(manifestPath(outputDir), JSON.stringify(manifest, null, 2));
}

export function manifestPath(outputDir: string): string {
  return path.join(outputDir, 'manifest.json');
}

export function trackPath(outputDir: string, record: ManifestTrack): string {
  if (record.fileName !== path.basename(record.fileName)) {
    throw new UserFacingError('Некорректное имя файла в manifest.json.');
  }
  return path.join(outputDir, 'tracks', record.fileName);
}

export async function existingFileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0 ? info.size : 0;
  } catch {
    return 0;
  }
}

export async function ensureOutputDirectories(outputDir: string): Promise<void> {
  await mkdir(path.join(outputDir, 'tracks'), { recursive: true });
  await mkdir(path.join(outputDir, 'playlists'), { recursive: true });
}
