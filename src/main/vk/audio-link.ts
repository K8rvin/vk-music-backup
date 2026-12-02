import { UserFacingError } from '../errors';
export interface AudioLinkTarget {
  ownerId: number;
  id: number;
  url: string;
}

export function normalizeAudioLink(input: string): AudioLinkTarget {
  let value = input.trim();
  if (!value) throw new UserFacingError('Вставьте ссылку на одну аудиозапись VK.');
  if (/^audio-?\d+_\d+$/i.test(value)) value = `https://vk.ru/${value}`;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UserFacingError('Некорректная ссылка на аудиозапись.');
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  if ((host !== 'vk.ru' && host !== 'vk.com') || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new UserFacingError('Допустимы только ссылки на аудиозапись vk.ru или vk.com.');
  }

  const match = /(?:^|\/)audio(-?\d+)_(\d+)(?:$|[/?#])/i.exec(url.pathname)
    ?? /audio(-?\d+)_(\d+)/i.exec(url.search);
  if (!match) {
    throw new UserFacingError('Не удалось найти ID аудиозаписи. Пример: https://vk.ru/audio123_456');
  }
  const ownerId = Number(match[1]);
  const id = Number(match[2]);
  if (!Number.isSafeInteger(ownerId) || !Number.isSafeInteger(id) || id <= 0) {
    throw new UserFacingError('Некорректный ID аудиозаписи.');
  }
  return {
    ownerId,
    id,
    url: `https://vk.ru/audio${ownerId}_${id}`,
  };
}
