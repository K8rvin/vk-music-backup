import { describe, expect, it } from 'vitest';
import { sanitizeFileComponent, trackBaseName, uniqueFileName } from '../src/main/files/names';

describe('file names', () => {
  it('removes Windows reserved characters and preserves Cyrillic', () => {
    expect(trackBaseName('Кино: Группа/крови', 'Песня* №1?')).toBe('Кино Группа крови - Песня №1');
  });

  it('handles reserved names and empty values', () => {
    expect(sanitizeFileComponent('CON')).toBe('_CON');
    expect(sanitizeFileComponent(' <> ')).toBe('Аудиозапись');
  });

  it('creates unique names without case collisions', () => {
    const used = new Set<string>();
    expect(uniqueFileName('Artist - Song', '.mp3', '1_1', used)).toBe('Artist - Song.mp3');
    expect(uniqueFileName('artist - song', '.mp3', '1_2', used)).toBe('artist - song [1_2].mp3');
    expect(uniqueFileName('artist - song', '.mp3', '1_2', used)).toBe('artist - song [1_2-2].mp3');
  });
});
