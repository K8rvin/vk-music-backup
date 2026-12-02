/* Audio parsing adapted from vk_api and NK Player; see NOTICE. */
import { load } from 'cheerio';
import { decode as decodeHtml } from 'he';
import { UserFacingError, VkAuthRequiredError, VkRateLimitError, VkSecurityCheckError } from '../errors';
import { decodeAudioUrl } from './audio-url-decoder';
import type { AudioReference, Playlist, Track } from './models';

export type AudioTransport = 'desktop' | 'mobile';

export interface AudioSectionPage {
  references: AudioReference[];
  tracks: Track[];
  hasMore: boolean;
  rawCount: number;
  nextOffset: number | null;
  transport: AudioTransport;
}

export interface PlaylistPage {
  playlists: Playlist[];
  rawCount: number;
  total: number;
}

interface AudioStream {
  url: string;
  type: 'mp3' | 'aac' | 'hls_ts' | 'hls';
}

export function trackKey(ownerId: number, id: number): string {
  return `${ownerId}_${id}`;
}

export function cleanVkText(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  return decodeHtml(text.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).trim();
}

export function parseVkJson(text: string): any {
  try {
    return JSON.parse(text.replace(/^<!--/, ''));
  } catch (error) {
    throw new UserFacingError('VK вернул HTML или неожиданный ответ вместо данных. Попробуйте повторить операцию.', { cause: error });
  }
}

export function parseAudioReference(value: unknown): AudioReference | null {
  let ownerId: number;
  let id: number;
  let actionHash: string | undefined;
  let urlHash: string | undefined;

  if (Array.isArray(value)) {
    ownerId = Number(value[1]);
    id = Number(value[0]);
    const hashes = typeof value[13] === 'string' ? value[13].split('/') : [];
    actionHash = hashes[2];
    urlHash = hashes[5];
  } else if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>;
    ownerId = Number(item.owner_id ?? item.ownerId);
    id = Number(item.id);
    actionHash = String(item.actionHash ?? item.action_hash ?? '') || undefined;
    urlHash = String(item.urlHash ?? item.url_hash ?? '') || undefined;
  } else {
    return null;
  }

  if (!Number.isSafeInteger(ownerId) || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }

  return { ownerId, id, actionHash: actionHash ?? '', urlHash: urlHash ?? '' };
}

export function canResolveAudioReference(reference: AudioReference): boolean {
  return Boolean(reference.actionHash && reference.urlHash);
}

export function parseAudioSection(text: string, accountId: number): AudioSectionPage {
  const json = parseVkJson(text);
  assertVkNavigation(json);
  const desktop = json?.payload?.[1]?.[0];
  const mobile = json?.data?.[0];
  const section = Array.isArray(desktop?.list) ? desktop : Array.isArray(mobile?.list) ? mobile : null;
  const transport: AudioTransport = section === desktop ? 'desktop' : 'mobile';

  if (!section) {
    throw new UserFacingError(
      `Не удалось прочитать список аудио. ${describeAudioResponse(json)} Проверьте музыку в веб-версии VK и пришлите разработчику только эту структуру ответа.`,
    );
  }

  return {
    references: section.list.map(parseAudioReference)
      .filter((item: AudioReference | null): item is AudioReference => item !== null),
    tracks: section.list.map((value: unknown) => parseTrack(value, accountId))
      .filter((track: Track | null): track is Track => track !== null),
    hasMore: Boolean(section.hasMore),
    rawCount: section.list.length,
    nextOffset: positiveOffset(section.nextOffset),
    transport,
  };
}

export function parseReloadedTracks(text: string, accountId: number): Track[] {
  const json = parseVkJson(text);
  assertVkNavigation(json);
  const desktop = json?.payload?.[1]?.[0];
  const mobile = json?.data?.[0];
  const values = Array.isArray(desktop) ? desktop : Array.isArray(mobile) ? mobile : null;
  if (!values) {
    if (isVkRateLimitResponse(json)) throw new VkRateLimitError();
    throw new UserFacingError(`VK не вернул данные треков. ${describeAudioResponse(json)}`);
  }
  return values
    .map((value) => parseTrack(value, accountId))
    .filter((track: Track | null): track is Track => track !== null);
}

export function parseOwnerPlaylists(text: string): PlaylistPage {
  const json = parseVkJson(text);
  assertVkNavigation(json);
  const payload = json?.payload?.[1];
  const items = payload?.[0];
  if (!Array.isArray(items)) {
    throw new UserFacingError(`VK не вернул плейлисты. ${describeAudioResponse(json)}`);
  }
  const playlists = items.map(parsePlaylistObject)
    .filter((playlist: Playlist | null): playlist is Playlist => playlist !== null);
  const total = Number(payload?.[1]);
  return {
    playlists,
    rawCount: items.length,
    total: Number.isSafeInteger(total) && total >= 0 ? total : items.length,
  };
}

export function parsePlaylists(html: string, _accountId: number): Playlist[] {
  const $ = load(html);
  const result: Playlist[] = [];

  $('.audioPlaylistsPage__item').each((_, element) => {
    const item = $(element);
    const href = item.find('.audioPlaylistsPage__itemLink').first().attr('href') ?? '';
    const idMatch = /act=audio_playlist(-?\d+)_(\d+)/.exec(href);
    if (!idMatch) return;

    const playlist = parsePlaylistObject({
      owner_id: Number(idMatch[1]),
      id: Number(idMatch[2]),
      title: item.find('.audioPlaylistsPage__title').first().text().trim(),
      author_name: item.find('.audioPlaylistsPage__author').first().text().trim(),
      href,
    });
    if (playlist) result.push(playlist);
  });

  return result.filter((playlist): playlist is Playlist => playlist !== null);
}

function parsePlaylistObject(value: unknown): Playlist | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, any>;
  const ownerId = Number(item.owner_id ?? item.ownerId);
  const id = Number(item.id);
  if (!Number.isSafeInteger(ownerId) || !Number.isSafeInteger(id)) return null;
  const original = item.original_identity ?? {};
  const originalOwnerId = Number(original.owner_id);
  const originalId = Number(original.playlist_id);
  const href = String(item.href ?? '');

  return {
    ownerId,
    id,
    title: cleanVkText(item.title) || `Плейлист ${id}`,
    artist: cleanVkText(item.author_name ?? item.author),
    accessHash: String(item.access_hash || '') || playlistHashFromHref(href),
    trackKeys: [],
    ...(Number.isSafeInteger(originalOwnerId) && Number.isSafeInteger(originalId)
      ? { originalOwnerId, originalId }
      : {}),
  };
}

function playlistHashFromHref(href: string): string | null {
  return /[?&]access_hash=([\w-]+)/.exec(href)?.[1]
    ?? /\/(?:album|playlist)\/-?\d+_\d+_([0-9a-f]+)/i.exec(href)?.[1]
    ?? null;
}

export function m3u8ToMp3(url: string): string | null {
  if (!url.includes('.m3u8')) return null;
  const converted = url.replace(/\/[0-9a-f]+(\/audios)?\/([0-9a-f]+)\/index\.m3u8/i, '$1/$2.mp3');
  return converted !== url ? converted : null;
}

export function parseTrack(value: unknown, accountId: number): Track | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const item = value as Record<string, any>;
    const reference = parseAudioReference(item);
    if (!reference) return null;
    const encodedUrl = typeof item.url === 'string' ? item.url : '';
    let decodedUrl = '';
    let decodingFailed = false;
    if (encodedUrl) {
      try {
        decodedUrl = decodeAudioUrl(encodedUrl, accountId);
      } catch {
        decodingFailed = true;
      }
    }
    const stream = pickAudioStream({ audio_streams: item.audio_streams });
    const sourceUrl = decodedUrl || stream?.url || '';
    return {
      ...reference,
      key: trackKey(reference.ownerId, reference.id),
      artist: cleanVkText(item.artist ?? item.performer) || 'Неизвестный исполнитель',
      title: cleanVkText(item.title) || `Аудиозапись ${reference.id}`,
      duration: Math.max(0, Number(item.duration) || 0),
      sourceUrl,
      directUrl: stream?.url || (decodedUrl ? m3u8ToMp3(decodedUrl) ?? decodedUrl : ''),
      coverUrl: String(item.coverUrl ?? item.cover_url ?? '').split(',').filter(Boolean)[0] ?? null,
      sourceError: !sourceUrl && decodingFailed ? 'Не удалось декодировать аудиоссылку VK.' : undefined,
      unavailableReason: !sourceUrl && !canResolveAudioReference(reference)
        ? 'VK не предоставляет аудиопоток или параметры загрузки для этой записи'
        : undefined,
      streamType: stream?.type,
    };
  }
  if (!Array.isArray(value)) return null;
  const id = Number(value[0]);
  const ownerId = Number(value[1]);
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(ownerId)) return null;

  const reference = parseAudioReference(value);
  if (!reference) return null;

  const encodedUrl = typeof value[2] === 'string' ? value[2] : '';
  let decodedUrl = '';
  let decodingFailed = false;
  if (encodedUrl) {
    try {
      decodedUrl = decodeAudioUrl(encodedUrl, accountId);
    } catch {
      decodingFailed = true;
    }
  }
  const stream = pickAudioStream(value[12]);
  const sourceUrl = decodedUrl || stream?.url || '';
  const directUrl = stream?.url || (decodedUrl ? m3u8ToMp3(decodedUrl) ?? decodedUrl : '');
  const covers = typeof value[14] === 'string' ? value[14].split(',').filter(Boolean) : [];

  return {
    ...reference,
    key: trackKey(ownerId, id),
    artist: cleanVkText(value[4]) || 'Неизвестный исполнитель',
    title: cleanVkText(value[3]) || `Аудиозапись ${id}`,
    duration: Math.max(0, Number(value[5]) || 0),
    sourceUrl,
    directUrl,
    coverUrl: covers[0] ?? null,
    sourceError: !sourceUrl && decodingFailed
      ? 'Не удалось декодировать аудиоссылку VK. Возможно, требуется обновление приложения.'
      : undefined,
    unavailableReason: !sourceUrl && !canResolveAudioReference(reference)
      ? 'VK не предоставляет аудиопоток или параметры загрузки для этой записи'
      : undefined,
    streamType: stream?.type,
  };
}

export interface AudioPageMatch {
  reference: AudioReference;
  track: Track | null;
}

export function parseAudioPage(html: string, accountId: number, ownerId: number, id: number): AudioPageMatch | null {
  const $ = load(html);
  let match: AudioPageMatch | null = null;
  $('[data-audio]').each((_, element) => {
    if (match) return;
    try {
      const value = JSON.parse($(element).attr('data-audio') ?? '');
      const reference = parseAudioReference(value);
      if (reference?.ownerId === ownerId && reference.id === id) {
        match = { reference, track: parseTrack(value, accountId) };
      }
    } catch {
      // Сторонние вложения на странице не должны мешать поиску нужного трека.
    }
  });
  return match;
}

function pickAudioStream(value: unknown): AudioStream | null {
  let flags: Record<string, unknown>;
  try {
    flags = typeof value === 'string' ? JSON.parse(value) : (value && typeof value === 'object' ? value : {});
  } catch {
    return null;
  }
  const streams = Array.isArray((flags as any).audio_streams) ? (flags as any).audio_streams : [];
  for (const type of ['mp3', 'aac', 'hls_ts', 'hls'] as const) {
    const stream = streams.find((item: any) => item?.type === type);
    if (!stream || typeof stream.url !== 'string' || !stream.url.startsWith('https://')) continue;
    const match = /[?&]expires=(\d+)/.exec(stream.url) ?? /\/expires\/(\d+)/.exec(stream.url);
    const expires = match ? Number(match[1]) * 1000 : 0;
    if (expires && expires < Date.now() + 60_000) continue;
    return { url: stream.url, type };
  }
  return null;
}

function positiveOffset(value: unknown): number | null {
  const offset = Number(value);
  return Number.isSafeInteger(offset) && offset > 0 ? offset : null;
}

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

function safeKeys(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '-';
  return Object.keys(value).slice(0, 12)
    .map((key) => /^[a-z0-9_-]{1,40}$/i.test(key) ? key : '?')
    .join(',') || '-';
}

function isVkRateLimitResponse(json: any): boolean {
  const details = json?.payload?.[1];
  const primitiveErrors = Array.isArray(details)
    ? details.filter((value) => typeof value === 'string' || typeof value === 'number')
    : [];
  const error = json?.error;
  const codes = [
    ...primitiveErrors,
    error?.error_code,
    error?.error_msg,
    details?.error_code,
    details?.error_msg,
    details?.code,
  ].filter((value) => typeof value === 'string' || typeof value === 'number');
  const normalized = codes.join(' ').toLowerCase();
  return /no_audios|rate.?limit|too.?many|слишком много/.test(normalized);
}

function navigationCategory(location: unknown): string {
  if (typeof location !== 'string' || !location) return '-';
  try {
    const url = new URL(location, 'https://vk.ru/');
    const host = url.hostname.toLowerCase();
    const isVk = host === 'vk.ru' || host.endsWith('.vk.ru') || host === 'vk.com' || host.endsWith('.vk.com');
    if (!isVk) return 'external';
    const value = `${host}${url.pathname}`.toLowerCase();
    if (host.startsWith('id.') || host.startsWith('login.') || /\/login|\/authorize|\/auth/.test(value)) return 'login';
    if (/challenge|captcha|429\.html|security/.test(value)) return 'security';
    if (/\/music|\/audios?/.test(value)) return 'music';
    return 'vk-internal';
  } catch {
    return 'invalid';
  }
}

function assertVkNavigation(json: any): void {
  if (!json || typeof json.location !== 'string') return;
  const category = navigationCategory(json.location);
  if (category === 'login') throw new VkAuthRequiredError();
  if (category === 'security' || category === 'external') {
    throw new VkSecurityCheckError('VK запросил проверку безопасности или внешний переход. Войдите ещё раз и выполните проверку вручную.');
  }
  const type = String(json.type ?? '-').replace(/[^\w.-]/g, '').slice(0, 30) || '-';
  throw new UserFacingError(`VK вернул команду перехода вместо данных (категория=${category}, type=${type}). Повторите попытку после обновления страницы музыки.`);
}

function describeAudioResponse(json: any): string {
  const desktop = json?.payload?.[1]?.[0];
  const mobile = json?.data?.[0];
  const navigation = navigationCategory(json?.location);
  const type = String(json?.type ?? '-').replace(/[^\w.-]/g, '').slice(0, 30) || '-';
  return `Структура ответа: верх=[${safeKeys(json)}], data=${valueType(json?.data)}, mobile[0]=${valueType(mobile)}, payload[1][0]=${valueType(desktop)}, ключи раздела=[${safeKeys(desktop ?? mobile)}], переход=${navigation}, type=${type}.`;
}
