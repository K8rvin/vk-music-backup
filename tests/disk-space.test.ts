import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ESTIMATED_TRACK_BYTES, estimateRequiredBytes, formatDiskBytes, getFreeDiskSpace } from '../src/main/files/disk-space';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('disk space estimation', () => {
  it('uses 20 MiB per downloadable track', () => {
    expect(ESTIMATED_TRACK_BYTES).toBe(20 * 1024 * 1024);
    expect(estimateRequiredBytes(886)).toBe(886 * 20 * 1024 * 1024);
    expect(() => estimateRequiredBytes(-1)).toThrow();
    expect(formatDiskBytes(estimateRequiredBytes(886))).toContain('ГиБ');
  });

  it('reads free space from the selected filesystem', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-space-'));
    directories.push(directory);
    expect(await getFreeDiskSpace(directory)).toBeGreaterThan(0);
  });
});
