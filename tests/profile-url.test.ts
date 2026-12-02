import { describe, expect, it } from 'vitest';
import { normalizeProfileUrl } from '../src/main/vk/profile-url';

describe('normalizeProfileUrl', () => {
  it.each([
    ['https://vk.ru/id123', 123, 'https://vk.ru/id123'],
    ['http://www.vk.com/id456?z=photo', 456, 'https://vk.ru/id456'],
    ['vk.ru/durov', null, 'https://vk.ru/durov'],
    ['@durov', null, 'https://vk.ru/durov'],
    ['https://m.vk.ru/audios789', 789, 'https://vk.ru/id789'],
    ['https://vk.ru/profile.php?id=321', 321, 'https://vk.ru/id321'],
  ])('normalizes %s', (input, id, url) => {
    expect(normalizeProfileUrl(input)).toMatchObject({ id, url });
  });

  it.each([
    '',
    'https://example.com/id123',
    'https://vk.ru/club123',
    'https://vk.ru/public',
    'https://vk.ru/id123/photos',
    'file:///C:/audio',
    'https://vk.ru/wall123_1',
  ])('rejects %s', (input) => {
    expect(() => normalizeProfileUrl(input)).toThrow();
  });
});
