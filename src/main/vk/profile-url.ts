import { UserFacingError } from '../errors';

export interface ProfileTarget {
  url: string;
  id: number | null;
  screenName: string | null;
}

const RESERVED_PATHS = new Set([
  'audio', 'audios', 'music', 'feed', 'login', 'logout', 'im', 'settings', 'friends',
  'photos', 'video', 'videos', 'wall', 'club', 'clubs', 'public', 'groups', 'apps',
  'dev', 'faq', 'support', 'restore', 'join', 'search', 'notifications', 'market',
]);

export function normalizeProfileUrl(input: string): ProfileTarget {
  let value = input.trim();
  if (!value) {
    throw new UserFacingError('Вставьте ссылку на ваш профиль VK.');
  }

  if (/^@?[\w.-]+$/i.test(value) && !/^https?:/i.test(value)) {
    value = `https://vk.ru/${value.replace(/^@/, '')}`;
  } else if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new UserFacingError('Некорректная ссылка. Пример: https://vk.ru/id123456');
  }

  const host = parsed.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  if (host !== 'vk.ru' && host !== 'vk.com') {
    throw new UserFacingError('Допустимы только ссылки на vk.ru или vk.com.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new UserFacingError('Ссылка должна использовать HTTPS.');
  }

  if (parsed.pathname === '/profile.php') {
    const id = Number(parsed.searchParams.get('id'));
    if (Number.isSafeInteger(id) && id > 0) {
      return { url: `https://vk.ru/id${id}`, id, screenName: null };
    }
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) {
    throw new UserFacingError('Укажите ссылку именно на профиль, а не на запись или сообщество.');
  }

  let segment: string;
  try {
    segment = decodeURIComponent(segments[0]).replace(/^@/, '');
  } catch {
    throw new UserFacingError('Некорректная ссылка на профиль.');
  }

  const audioMatch = /^audios(\d+)$/i.exec(segment);
  if (audioMatch) {
    segment = `id${audioMatch[1]}`;
  }

  const idMatch = /^id(\d+)$/i.exec(segment);
  if (idMatch) {
    const id = Number(idMatch[1]);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new UserFacingError('Некорректный числовой ID профиля.');
    }
    return { url: `https://vk.ru/id${id}`, id, screenName: null };
  }

  if (RESERVED_PATHS.has(segment.toLowerCase()) || /^(?:(?:club|public|event)\d*|wall-?\d)/i.test(segment)) {
    throw new UserFacingError('Нужна ссылка на личный профиль, а не на сообщество или служебный раздел.');
  }
  if (!/^[a-z0-9_.-]+$/i.test(segment)) {
    throw new UserFacingError('Не удалось распознать короткое имя профиля VK.');
  }

  return { url: `https://vk.ru/${segment}`, id: null, screenName: segment };
}
