import { describe, expect, it } from 'vitest';
import { normalizeAudioLink } from '../src/main/vk/audio-link';
import { parseAudioPage } from '../src/main/vk/parser';
import { audioArray } from './fixtures';

describe('single audio links', () => {
  it.each([
    ['audio123_456', 123, 456],
    ['https://vk.ru/audio-200_456', -200, 456],
    ['https://vk.ru/audios123?z=audio123_456%2Fplaylist', 123, 456],
    ['https://vk.com/music?z=audio-200_789', -200, 789],
  ])('parses %s', (input, ownerId, id) => {
    expect(normalizeAudioLink(input)).toMatchObject({ ownerId, id });
  });

  it.each([
    '',
    'https://example.com/audio123_456',
    'https://vk.ru/id123',
    'https://vk.ru/music/catalog/only-token',
  ])('rejects %s', (input) => {
    expect(() => normalizeAudioLink(input)).toThrow();
  });

  it('extracts the requested track from a VK HTML page', () => {
    const audio = audioArray(456, 123);
    const html = `<div data-audio='${JSON.stringify(audio)}'></div>`;
    const match = parseAudioPage(html, 123, 123, 456);
    expect(match?.reference).toMatchObject({ ownerId: 123, id: 456 });
    expect(match?.track?.sourceUrl).toContain('track.mp3');
  });
});
