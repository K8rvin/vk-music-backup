/*
 * Adapted from vk_api (Copyright 2019 python273), Apache License 2.0.
 * Changes: TypeScript port, strict input validation and localized errors.
 * See NOTICE and licenses/Apache-2.0.txt.
 */
import { UserFacingError } from '../errors';

const VK_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0PQRSTUVWXYZO123456789+/=';

function decodeBase(string: string): string {
  const result: string[] = [];
  let index = 0;
  let value = 0;

  for (const symbol of string) {
    const symbolIndex = VK_ALPHABET.indexOf(symbol);
    if (symbolIndex === -1) continue;

    if (index % 4 !== 0) {
      index += 1;
      value = (value << 6) + symbolIndex;
      result.push(String.fromCharCode(0xff & (value >> ((-2 * index) & 6))));
    } else {
      value = symbolIndex;
      index += 1;
    }
  }

  return result.join('');
}

function rotate(string: string, offset: number): string {
  const alphabet = VK_ALPHABET + VK_ALPHABET;
  return Array.from(string, (symbol) => {
    const index = alphabet.indexOf(symbol);
    if (index === -1) return symbol;
    let target = index - offset;
    if (target < 0) target += alphabet.length;
    return alphabet[target];
  }).join('');
}

function permutation(length: number, seed: number): number[] {
  if (!length) return [];
  const result: number[] = [];
  let value = seed;
  for (let index = length - 1; index >= 0; index -= 1) {
    value = ((length * (index + 1)) ^ (value + index)) % length;
    result.push(value);
  }
  return result.reverse();
}

function shuffle(string: string, seed: number): string {
  if (!string.length) return string;
  const indexes = permutation(string.length, seed);
  const characters = Array.from(string);

  for (let index = 1; index < characters.length; index += 1) {
    const sourceIndex = indexes[characters.length - 1 - index];
    const current = characters[index];
    const [removed] = characters.splice(sourceIndex, 1, current);
    characters[index] = removed;
  }

  return characters.join('');
}

export function decodeAudioUrl(encoded: string, userId: number): string {
  if (!encoded.includes('audio_api_unavailable')) return encoded;

  const extra = encoded.split('?extra=')[1];
  if (!extra) throw new UserFacingError('VK вернул неизвестный формат аудиоссылки.');
  const [encodedUrl, encodedOperations] = extra.split('#');
  if (!encodedUrl || !encodedOperations) {
    throw new UserFacingError('VK вернул неполную аудиоссылку.');
  }

  let result = decodeBase(encodedUrl);
  const operations = decodeBase(encodedOperations).split('\t').reverse();

  for (const operation of operations) {
    const [command, argument] = operation.split('\v');
    switch (command) {
      case 'v':
        result = Array.from(result).reverse().join('');
        break;
      case 'r':
        result = rotate(result, Number(argument));
        break;
      case 'x':
        if (!argument) throw new UserFacingError('Ошибка декодирования аудиоссылки VK.');
        result = Array.from(result, (symbol) =>
          String.fromCharCode(symbol.charCodeAt(0) ^ argument.charCodeAt(0)),
        ).join('');
        break;
      case 's':
        result = shuffle(result, Number(argument));
        break;
      case 'i':
        result = shuffle(result, Number(argument) ^ userId);
        break;
      default:
        throw new UserFacingError('VK изменил формат аудиоссылок. Требуется обновление приложения.');
    }
  }

  return result;
}
