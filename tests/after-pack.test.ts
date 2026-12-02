import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import afterPack from '../scripts/after-pack.cjs';

describe('afterPack locale pruning', () => {
  it('keeps Russian and US English locales only', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vk-locales-'));
    try {
      const locales = path.join(directory, 'locales');
      await mkdir(locales);
      await Promise.all(['ru.pak', 'en-US.pak', 'fr.pak', 'de.pak'].map((file) => writeFile(path.join(locales, file), file)));
      await afterPack({ appOutDir: directory });

      expect(await readFile(path.join(locales, 'ru.pak'), 'utf8')).toBe('ru.pak');
      expect(await readFile(path.join(locales, 'en-US.pak'), 'utf8')).toBe('en-US.pak');
      await expect(readFile(path.join(locales, 'fr.pak'))).rejects.toThrow();
      await expect(readFile(path.join(locales, 'de.pak'))).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
