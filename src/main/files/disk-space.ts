import { mkdir, statfs } from 'node:fs/promises';

export const ESTIMATED_TRACK_BYTES = 20 * 1024 * 1024;

export function estimateRequiredBytes(trackCount: number): number {
  if (!Number.isSafeInteger(trackCount) || trackCount < 0) {
    throw new Error('Invalid track count');
  }
  return trackCount * ESTIMATED_TRACK_BYTES;
}

export async function getFreeDiskSpace(directory: string): Promise<number> {
  await mkdir(directory, { recursive: true });
  const stats = await statfs(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

export function formatDiskBytes(bytes: number): string {
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  const safe = Math.max(0, bytes);
  const index = Math.min(Math.floor(Math.log(Math.max(1, safe)) / Math.log(1024)), units.length - 1);
  const value = safe / 1024 ** index;
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: index >= 3 ? 1 : 0 })} ${units[index]}`;
}
