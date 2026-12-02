/*
 * VK mobile-web flow adapted from vk_api (Apache License 2.0).
 * Modern desktop request flow adapted from NK Player (MIT); see NOTICE.
 * Changes: Electron session integration, fallback, cancellation, retries and typed models.
 */
import type { Cookie } from 'electron';
import {
  OperationCancelledError,
  UserFacingError,
  VkAccessError,
  VkAuthRequiredError,
  VkRateLimitError,
  VkSecurityCheckError,
} from '../errors';
import { OperationControl } from '../operation-control';
import { canResolveAudioReference, parseAudioPage, parseAudioSection, parseOwnerPlaylists, parsePlaylists, parseReloadedTracks, trackKey, type AudioSectionPage, type AudioTransport, type PlaylistPage } from './parser';
import { normalizeAudioLink } from './audio-link';
import type {
  AudioReference,
  Playlist,
  ScanIssue,
  ScanProgress,
  ScanResult,
  Track,
} from './models';

const MOBILE_AUDIO_URL = 'https://m.vk.ru/audio';
const DESKTOP_AUDIO_URL = 'https://vk.ru/al_audio.php';
const TRACKS_PER_PAGE = 2000;
const ALBUMS_PER_PAGE = 100;
const RELOAD_GROUP_SIZE = 10;
const RELOAD_DELAY_MS = 1200;
const REQUEST_DELAY_MS = 350;
const MAX_REQUEST_ATTEMPTS = 3;
const URLS_PER_COOLDOWN = 300;
const URL_COOLDOWN_MS = 45_000;
const RATE_LIMIT_RETRY_MS = 60_000;
const RATE_LIMIT_ATTEMPTS = 4;

function desktopEndpoint(action: string): string {
  return `${DESKTOP_AUDIO_URL}?act=${encodeURIComponent(action)}`;
}

export interface VkSession {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  getUserAgent(): string;
  cookies: {
    get(filter: { url: string }): Promise<Cookie[]>;
    set(details: {
      url: string;
      name: string;
      value: string;
      domain?: string;
      path?: string;
      secure?: boolean;
    }): Promise<void>;
  };
}

export class MediaHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'MediaHttpError';
  }
}

function referenceString(reference: AudioReference): string {
  return `${reference.ownerId}_${reference.id}_${reference.actionHash}_${reference.urlHash}`;
}

interface AudioSectionResult {
  trackKeys: string[];
  recordCount: number;
}

export class VkWebClient {
  private lastRequestAt = 0;
  private initialized = false;
  private desktopInitialized = false;
  private resolvedSinceCooldown = 0;

  constructor(
    private readonly vkSession: VkSession,
    private readonly accountId: number,
  ) {}

  async scan(
    control: OperationControl,
    onProgress: (progress: ScanProgress) => void,
  ): Promise<ScanResult> {
    await this.initializeDesktopSession(control);
    const tracks = new Map<string, Track>();
    const issues: ScanIssue[] = [];
    const reportedIssues = new Set<string>();
    const reportIssue = (issue: ScanIssue) => {
      const key = `${issue.trackKey}:${issue.reason}`;
      if (reportedIssues.has(key)) return;
      reportedIssues.add(key);
      issues.push(issue);
    };
    let resolved = 0;

    const collect = async (references: AudioReference[], initialTracks: Track[]): Promise<string[]> => {
      for (const track of initialTracks) {
        const existing = tracks.get(track.key);
        const hasSource = Boolean(track.sourceUrl);
        const hasHashes = canResolveAudioReference(track);
        const shouldReplace = !existing
          || (!existing.sourceUrl && hasSource)
          || (!canResolveAudioReference(existing) && hasHashes);
        if (shouldReplace) tracks.set(track.key, track);
      }
      const unique = new Map(references.map((reference) => [trackKey(reference.ownerId, reference.id), reference]));
      const keys: string[] = [];
      for (const reference of unique.values()) {
        const key = trackKey(reference.ownerId, reference.id);
        if (!tracks.has(key)) {
          tracks.set(key, {
            ...reference,
            key,
            artist: 'Неизвестный исполнитель',
            title: `Аудиозапись ${reference.id}`,
            duration: 0,
            sourceUrl: '',
            directUrl: '',
            coverUrl: null,
            unavailableReason: !canResolveAudioReference(reference)
              ? 'VK не предоставляет аудиопоток или параметры загрузки для этой записи'
              : undefined,
          });
        }
        keys.push(key);
      }
      return keys;
    };

    onProgress({ stage: 'library', message: 'Сканирование раздела «Моя музыка»…', discovered: 0, resolved: 0 });
    const librarySection = await this.scanAudioSection(
      this.accountId,
      -1,
      null,
      control,
      collect,
      (discovered) => onProgress({
        stage: 'library',
        message: `Найдено в «Моей музыке»: ${discovered}`,
        discovered,
        resolved,
      }),
    );

    const libraryTrackKeys = librarySection.trackKeys;
    onProgress({ stage: 'playlists', message: 'Поиск ваших плейлистов…', discovered: tracks.size, resolved });
    const playlists = await this.listPlaylists(control);

    for (let index = 0; index < playlists.length; index += 1) {
      const playlist = playlists[index];
      onProgress({
        stage: 'playlist',
        message: `Плейлист ${index + 1}/${playlists.length}: ${playlist.title}`,
        discovered: tracks.size,
        resolved,
      });
      const knownBefore = new Set(tracks.keys());
      try {
        const section = await this.scanAudioSection(
          playlist.ownerId,
          playlist.id,
          playlist.accessHash,
          control,
          collect,
          (discovered) => onProgress({
            stage: 'playlist',
            message: `${playlist.title}: ${playlist.trackKeys.length || discovered} треков`,
            discovered: tracks.size,
            resolved,
          }),
        );
        playlist.trackKeys = section.trackKeys;
        playlist.recordCount = section.recordCount;
        playlist.newTrackCount = section.trackKeys.filter((key) => !knownBefore.has(key)).length;
        playlist.duplicateCount = Math.max(0, section.recordCount - playlist.newTrackCount);
        playlist.unavailableCount = section.trackKeys.filter((key) => tracks.get(key)?.unavailableReason).length;
      } catch (error) {
        if (!(error instanceof VkAccessError)) throw error;
        playlist.error = error.message;
        reportIssue({
          trackKey: `playlist_${playlist.ownerId}_${playlist.id}`,
          artist: 'Плейлист',
          title: playlist.title,
          reason: error.message,
        });
      }
    }

    const totalRecords = librarySection.recordCount + playlists.reduce((sum, playlist) => sum + (playlist.recordCount ?? 0), 0);
    const unavailableRecords = Array.from(tracks.values()).filter((track) => track.unavailableReason).length;
    return {
      accountId: this.accountId,
      tracks: Array.from(tracks.values()),
      libraryTrackKeys: Array.from(new Set(libraryTrackKeys)),
      playlists,
      issues,
      stats: {
        libraryRecords: librarySection.recordCount,
        totalRecords,
        uniqueRecords: tracks.size,
        availableRecords: tracks.size - unavailableRecords,
        unavailableRecords,
        duplicateRecords: Math.max(0, totalRecords - tracks.size),
        playlistsFound: playlists.length,
        playlistsFailed: playlists.filter((playlist) => playlist.error).length,
      },
    };
  }

  async reloadTrack(reference: AudioReference, control: OperationControl): Promise<Track> {
    if (!canResolveAudioReference(reference)) {
      throw new VkAccessError('Трек найден, но VK не отдаёт аудиопоток или параметры загрузки.');
    }
    await this.initializeDesktopSession(control);
    const [track] = await this.resolveReferences([reference], control);
    if (!track) throw new VkAccessError('Трек больше недоступен в VK.');
    return track;
  }

  async loadTracks(
    references: AudioReference[],
    control: OperationControl,
    onResolved?: (count: number) => void,
    onNotice?: (message: string) => void,
  ): Promise<Track[]> {
    return this.resolveReferences(references, control, onResolved, onNotice);
  }

  async getTrackByLink(input: string, control: OperationControl): Promise<Track> {
    const target = normalizeAudioLink(input);
    await this.initializeDesktopSession(control);
    let match: ReturnType<typeof parseAudioPage> = null;
    try {
      const html = await this.get(target.url, control);
      match = parseAudioPage(html, this.accountId, target.ownerId, target.id);
    } catch (error) {
      if (error instanceof OperationCancelledError || error instanceof VkAuthRequiredError || error instanceof VkSecurityCheckError) throw error;
    }
    if (!match) {
      await this.initializeMobileSession(control);
      const html = await this.get(target.url.replace('https://vk.ru/', 'https://m.vk.ru/'), control);
      match = parseAudioPage(html, this.accountId, target.ownerId, target.id);
    }
    if (!match) throw new VkAccessError('Аудиозапись по ссылке не найдена или недоступна вашему аккаунту.');
    if (match.track && (match.track.sourceUrl || match.track.unavailableReason)) return match.track;
    if (!canResolveAudioReference(match.reference)) {
      throw new VkAccessError('Трек найден, но VK не отдаёт аудиопоток или параметры загрузки.');
    }
    try {
      return await this.reloadTrack(match.reference, control);
    } catch (error) {
      if (error instanceof VkAccessError && match.track) {
        return { ...match.track, unavailableReason: 'VK не вернул аудиопоток для этой записи' };
      }
      throw error;
    }
  }

  async fetchMedia(url: string, signal: AbortSignal): Promise<Response> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      throw new UserFacingError('VK вернул небезопасную ссылку на аудиофайл.');
    }

    try {
      const response = await this.vkSession.fetch(parsed, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        signal,
        headers: await this.mediaHeaders(url, false),
      });
      if (!response.ok) throw new MediaHttpError(response.status);
      const contentType = response.headers.get('content-type') ?? '';
      if (/text\/html|application\/json/i.test(contentType)) {
        throw new UserFacingError('Вместо аудиофайла получена страница ошибки.');
      }
      return response;
    } catch (error) {
      if (signal.aborted) throw new OperationCancelledError();
      throw error;
    }
  }

  async mediaHeaders(url: string, includeCookie = true): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'User-Agent': this.vkSession.getUserAgent(),
      Referer: 'https://vk.ru/',
      Accept: 'audio/*,*/*;q=0.8',
    };
    if (includeCookie) {
      const cookie = await this.cookieHeader(url);
      if (cookie) headers.Cookie = cookie;
    }
    return headers;
  }

  private async cookieHeader(url: string): Promise<string> {
    const cookies = await this.vkSession.cookies.get({ url });
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  private async initializeDesktopSession(control: OperationControl): Promise<void> {
    if (this.desktopInitialized) return;
    await control.checkpoint();
    await this.setDefaultCookies();
    await this.get('https://vk.ru/audio', control);
    this.desktopInitialized = true;
  }

  private async setDefaultCookies(): Promise<void> {
    for (const cookie of [
      { name: 'remixaudio_show_alert_today', value: '0' },
      { name: 'remixmdevice', value: '1920/1080/2/!!-!!!!' },
    ]) {
      await this.vkSession.cookies.set({
        url: 'https://vk.ru/',
        domain: '.vk.ru',
        path: '/',
        secure: true,
        ...cookie,
      });
    }
  }

  private async initializeMobileSession(control: OperationControl): Promise<void> {
    if (this.initialized) return;
    await control.checkpoint();
    await this.setDefaultCookies();
    await this.get('https://m.vk.ru/', control);
    this.initialized = true;
  }

  private async listPlaylists(control: OperationControl): Promise<Playlist[]> {
    const result = new Map<string, Playlist>();
    const seenPages = new Set<string>();
    let offset = 0;
    let pageNumber = 0;
    let transport: AudioTransport = 'desktop';

    while (true) {
      await control.checkpoint();
      pageNumber += 1;
      if (pageNumber > 1000) throw new UserFacingError('Слишком много страниц плейлистов. Сканирование остановлено для безопасности.');

      let page: PlaylistPage;
      if (transport === 'desktop') {
        const text = await this.post(desktopEndpoint('owner_playlists'), {
          act: 'owner_playlists',
          al: 1,
          is_attach: 0,
          offset,
          owner_id: this.accountId,
          access_hash: '',
        }, control);
        try {
          page = parseOwnerPlaylists(text);
        } catch (error) {
          if (error instanceof VkAuthRequiredError || error instanceof VkSecurityCheckError) throw error;
          if (offset !== 0) throw error;
          transport = 'mobile';
          continue;
        }
      } else {
        await this.initializeMobileSession(control);
        const url = `${MOBILE_AUDIO_URL}?act=audio_playlists${this.accountId}&offset=${offset}`;
        const html = await this.get(url, control);
        if (!html.trim()) throw new VkAccessError('VK не открыл список плейлистов. Проверьте доступ к музыке.');
        const playlists = parsePlaylists(html, this.accountId);
        page = { playlists, rawCount: playlists.length, total: 0 };
      }

      if (!page.rawCount) break;
      const fingerprint = page.playlists.map((playlist) => `${playlist.ownerId}_${playlist.id}`).join(',');
      if (fingerprint && seenPages.has(fingerprint)) {
        throw new UserFacingError('VK повторил страницу плейлистов. Сканирование остановлено, чтобы не зациклиться.');
      }
      seenPages.add(fingerprint);
      for (const playlist of page.playlists) result.set(`${playlist.ownerId}_${playlist.id}`, playlist);

      if (transport === 'desktop') {
        offset += page.rawCount;
        if (offset >= page.total) break;
      } else {
        offset += ALBUMS_PER_PAGE;
      }
    }

    return Array.from(result.values());
  }

  private async scanAudioSection(
    ownerId: number,
    playlistId: number,
    accessHash: string | null,
    control: OperationControl,
    collect: (references: AudioReference[], initialTracks: Track[]) => Promise<string[]>,
    onPage: (discovered: number) => void,
  ): Promise<AudioSectionResult> {
    const keys: string[] = [];
    let recordCount = 0;
    const seenFingerprints = new Set<string>();
    let offset = 0;
    let transport: AudioTransport = 'desktop';
    let pages = 0;

    while (true) {
      await control.checkpoint();
      if (++pages > 1000) throw new UserFacingError('Слишком много страниц аудио. Сканирование остановлено для безопасности.');
      let text: string;
      if (transport === 'desktop') {
        text = await this.post(desktopEndpoint('load_section'), {
          act: 'load_section',
          al: 1,
          claim: 0,
          context: ownerId === this.accountId ? 'my' : ownerId < 0 ? 'group_list' : 'user_playlists',
          from_id: this.accountId,
          is_loading_all: 1,
          is_preload: 0,
          offset,
          owner_id: ownerId,
          playlist_id: playlistId,
          type: 'playlist',
          access_hash: accessHash ?? '',
        }, control);
      } else {
        await this.initializeMobileSession(control);
        text = await this.post(MOBILE_AUDIO_URL, {
          act: 'load_section',
          owner_id: ownerId,
          playlist_id: playlistId,
          offset,
          type: 'playlist',
          access_hash: accessHash ?? '',
          is_loading_all: 1,
        }, control);
      }

      let page: AudioSectionPage;
      try {
        page = parseAudioSection(text, this.accountId);
      } catch (error) {
        if (error instanceof VkAuthRequiredError || error instanceof VkSecurityCheckError) throw error;
        if (transport !== 'desktop' || offset !== 0) throw error;
        transport = 'mobile';
        continue;
      }
      transport = page.transport;
      if (!page.rawCount) break;
      recordCount += page.rawCount;

      const fingerprint = page.references.map(referenceString).join(',');
      if (fingerprint && seenFingerprints.has(fingerprint)) {
        throw new UserFacingError('VK повторил уже загруженную страницу. Сканирование остановлено, чтобы не зациклиться.');
      }
      seenFingerprints.add(fingerprint);

      keys.push(...await collect(page.references, page.tracks));
      onPage(keys.length);
      if (!page.hasMore) break;
      const nextOffset = page.nextOffset ?? offset + TRACKS_PER_PAGE;
      if (nextOffset <= offset) throw new UserFacingError('VK вернул некорректный offset следующей страницы.');
      offset = nextOffset;
    }

    return { trackKeys: Array.from(new Set(keys)), recordCount };
  }

  private async resolveReferences(
    references: AudioReference[],
    control: OperationControl,
    onResolved?: (count: number) => void,
    onNotice?: (message: string) => void,
  ): Promise<Track[]> {
    const result: Track[] = [];
    const resolvableReferences = references.filter(canResolveAudioReference);
    for (let index = 0; index < resolvableReferences.length; index += RELOAD_GROUP_SIZE) {
      await control.checkpoint();
      const group = resolvableReferences.slice(index, index + RELOAD_GROUP_SIZE);
      if (!group.length) continue;
      const ids = group.map(referenceString).join(',');
      const loadDesktop = async () => {
        const text = await this.post(desktopEndpoint('reload_audio'), {
          act: 'reload_audio',
          al: 1,
          ids,
        }, control);
        return parseReloadedTracks(text, this.accountId);
      };
      const loadMobile = async () => {
        await this.initializeMobileSession(control);
        const text = await this.post(MOBILE_AUDIO_URL, {
          act: 'reload_audio',
          ids,
        }, control);
        return parseReloadedTracks(text, this.accountId);
      };

      let tracks: Track[] | undefined;
      for (let attempt = 1; attempt <= RATE_LIMIT_ATTEMPTS && !tracks; attempt += 1) {
        try {
          tracks = await loadDesktop();
        } catch (desktopError) {
          if (desktopError instanceof VkAuthRequiredError || desktopError instanceof VkSecurityCheckError) throw desktopError;
          if (desktopError instanceof VkRateLimitError) {
            if (attempt === RATE_LIMIT_ATTEMPTS) throw desktopError;
            onNotice?.(`VK ограничил выдачу ссылок. Ждём ${RATE_LIMIT_RETRY_MS / 1000} секунд и повторяем ту же пачку…`);
            await control.delay(RATE_LIMIT_RETRY_MS);
            continue;
          }
          try {
            tracks = await loadMobile();
          } catch (mobileError) {
            if (mobileError instanceof VkAuthRequiredError || mobileError instanceof VkSecurityCheckError) throw mobileError;
            if (mobileError instanceof VkRateLimitError && attempt < RATE_LIMIT_ATTEMPTS) {
              onNotice?.(`VK ограничил выдачу ссылок. Ждём ${RATE_LIMIT_RETRY_MS / 1000} секунд и повторяем ту же пачку…`);
              await control.delay(RATE_LIMIT_RETRY_MS);
              continue;
            }
            throw mobileError;
          }
        }
      }
      if (!tracks) throw new VkRateLimitError();
      tracks = tracks.map((track) => !track.sourceUrl && !track.sourceError
        ? { ...track, unavailableReason: 'VK не вернул аудиопоток для этой записи' }
        : track);
      result.push(...tracks);
      onResolved?.(tracks.length);

      this.resolvedSinceCooldown += group.length;
      if (this.resolvedSinceCooldown >= URLS_PER_COOLDOWN) {
        onNotice?.(`Получено ${URLS_PER_COOLDOWN} ссылок. Пауза ${URL_COOLDOWN_MS / 1000} секунд для соблюдения лимита VK…`);
        await control.delay(URL_COOLDOWN_MS);
        this.resolvedSinceCooldown = 0;
      }
      if (index + RELOAD_GROUP_SIZE < resolvableReferences.length) {
        await control.delay(RELOAD_DELAY_MS);
      }
    }
    return result;
  }

  private async get(url: string, control: OperationControl): Promise<string> {
    return this.request(url, { method: 'GET' }, control);
  }

  private async post(
    url: string,
    values: Record<string, string | number>,
    control: OperationControl,
  ): Promise<string> {
    return this.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: url.startsWith(DESKTOP_AUDIO_URL) ? 'https://vk.ru/audio' : 'https://m.vk.ru/audio',
      },
      body: new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)])).toString(),
    }, control);
  }

  private async request(url: string, init: RequestInit, control: OperationControl): Promise<string> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt += 1) {
      await control.checkpoint();
      const elapsed = Date.now() - this.lastRequestAt;
      if (elapsed < REQUEST_DELAY_MS) await control.delay(REQUEST_DELAY_MS - elapsed);

      try {
        this.lastRequestAt = Date.now();
        const response = await this.vkSession.fetch(url, {
          ...init,
          credentials: 'include',
          redirect: 'follow',
          signal: control.signal,
          headers: {
            'User-Agent': this.vkSession.getUserAgent(),
            'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.7',
            'X-Requested-With': 'XMLHttpRequest',
            ...(init.headers ?? {}),
          },
        });
        this.lastRequestAt = Date.now();

        if (response.status === 429 || response.status >= 500) {
          if (attempt < MAX_REQUEST_ATTEMPTS) {
            const retryAfter = Number(response.headers.get('retry-after'));
            const delay = Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 10_000)
              : attempt * 1500;
            await control.delay(delay);
            continue;
          }
          throw new UserFacingError(`VK временно недоступен (HTTP ${response.status}). Повторите попытку позже.`);
        }

        this.assertLocation(response.url);
        if (response.status === 401) throw new VkAuthRequiredError();
        if (response.status === 403) throw new VkAccessError('VK запретил доступ к этому разделу музыки.');
        if (!response.ok) throw new UserFacingError(`Ошибка VK: HTTP ${response.status}.`);

        const contentType = response.headers.get('content-type') ?? '';
        const charset = /charset=([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
        const buffer = await response.arrayBuffer();
        let text: string;
        try {
          text = new TextDecoder(charset).decode(buffer);
        } catch {
          text = new TextDecoder('utf-8').decode(buffer);
        }
        const firstPagePart = text.slice(0, 80_000);
        if (/name=["']pass["']/i.test(firstPagePart) && /name=["'](?:email|login|username)["']/i.test(firstPagePart)) {
          throw new VkAuthRequiredError();
        }
        return text;
      } catch (error) {
        if (control.signal.aborted) throw new OperationCancelledError();
        if (error instanceof UserFacingError) throw error;
        lastError = error;
        if (attempt < MAX_REQUEST_ATTEMPTS) {
          await control.delay(attempt * 1200);
          continue;
        }
      }
    }

    throw new UserFacingError('Не удалось связаться с VK. Проверьте подключение к интернету.', { cause: lastError });
  }

  private assertLocation(rawUrl: string): void {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    const location = `${url.hostname}${url.pathname}`.toLowerCase();
    if (location.includes('challenge') || location.includes('429.html') || location.includes('captcha')) {
      throw new VkSecurityCheckError();
    }
    if (url.hostname === 'id.vk.ru' || url.hostname === 'login.vk.ru' || /\/login/.test(url.pathname)) {
      throw new VkAuthRequiredError();
    }
  }
}
