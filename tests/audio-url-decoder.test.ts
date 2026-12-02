import { describe, expect, it } from 'vitest';
import { decodeAudioUrl } from '../src/main/vk/audio-url-decoder';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0PQRSTUVWXYZO123456789+/=';

function encodeBase(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  let result = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    result += ALPHABET[a >> 2];
    result += ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) result += ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) result += ALPHABET[c & 63];
  }
  return result;
}

function encodedUrl(original: string, operations: string[]): string {
  let transformed = original;
  // Декодер выполняет reverse(v), затем xor(x). Готовим соответствующий вход.
  transformed = Array.from(transformed).reverse().join('');
  transformed = Array.from(transformed, (char) => String.fromCharCode(char.charCodeAt(0) ^ 65)).join('');
  return `https://vk.ru/audio_api_unavailable?extra=${encodeBase(transformed)}#${encodeBase(operations.join('\t'))}`;
}

describe('audio URL decoder', () => {
  it('leaves ordinary URLs unchanged', () => {
    expect(decodeAudioUrl('https://audio.example/a.mp3', 1)).toBe('https://audio.example/a.mp3');
  });

  it('applies VK operations in reverse order', () => {
    const original = 'https://audio.example/test.mp3';
    expect(decodeAudioUrl(encodedUrl(original, ['x\vA', 'v']), 42)).toBe(original);
  });

  it('rejects malformed encoded values', () => {
    expect(() => decodeAudioUrl('https://vk.ru/audio_api_unavailable?extra=broken', 1)).toThrow();
  });
});
