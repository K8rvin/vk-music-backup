import { describe, expect, it, vi } from 'vitest';
import type { Cookie } from 'electron';
import { VkWebClient, type VkSession } from '../src/main/vk/client';
import { OperationControl } from '../src/main/operation-control';

function audio(id: number, includeUrl = true): unknown[] {
  const value: unknown[] = [];
  value[0] = id;
  value[1] = 123;
  value[2] = includeUrl ? `https://audio.example/${id}.mp3` : '';
  value[3] = `Track ${id}`;
  value[4] = 'Artist';
  value[5] = 100;
  value[13] = `x/y/action${id}/z/w/url${id}/end`;
  value[14] = '';
  return value;
}

class FakeSession implements VkSession {
  readonly requests: string[] = [];
  constructor(
    private readonly omittedTracks = new Set<number>(),
    private readonly modernDesktop = true,
    private rateLimitFailures = 0,
    private readonly includeGreyTrack = false,
  ) {}
  getUserAgent(): string { return 'Test'; }
  readonly cookies = {
    get: async (_filter: { url: string }): Promise<Cookie[]> => [],
    set: async () => undefined,
  };

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = String(input);
    const body = String(init?.body ?? '');
    this.requests.push(`${url} ${body}`);
    if (url === 'https://vk.ru/audio') return new Response('<html><body>Desktop VK</body></html>');
    if (url === 'https://vk.ru/audio123_9') {
      return new Response(`<div data-audio='${JSON.stringify(audio(9))}'></div>`);
    }
    if (url === 'https://m.vk.ru/') return new Response('<html><body>Mobile VK</body></html>');
    if (url.includes('act=audio_playlists')) {
      const offset = new URL(url).searchParams.get('offset');
      const html = offset === '0'
        ? '<div class="audioPlaylistsPage__item"><a class="audioPlaylistsPage__itemLink" href="/audio?act=audio_playlist123_7&amp;access_hash=abc"></a><span class="audioPlaylistsPage__title">List</span></div>'
        : '<html><body>No more</body></html>';
      return new Response(html);
    }

    const values = new URLSearchParams(body);
    const parsedUrl = new URL(url);
    const desktop = parsedUrl.hostname === 'vk.ru' && parsedUrl.pathname === '/al_audio.php';
    if (values.get('act') === 'owner_playlists') {
      return Response.json({ payload: [1, [[{
        owner_id: 123, id: 7, title: 'List', author_name: 'Me', access_hash: 'abc',
      }], 1]] });
    }
    if (values.get('act') === 'load_section') {
      if (desktop && !this.modernDesktop) return Response.json({ payload: [1, [{}]] });
      const playlist = values.get('playlist_id');
      const list = playlist === '-1'
        ? [audio(1, desktop)]
        : [audio(1, desktop), audio(2, desktop)];
      if (playlist !== '-1' && this.includeGreyTrack) {
        const grey = audio(3, false);
        grey[3] = 'Grey unavailable';
        grey[13] = '';
        list.push(grey);
        const greyDuplicate = audio(2, false);
        greyDuplicate[3] = 'Duplicate without hashes';
        greyDuplicate[13] = '';
        list.push(greyDuplicate);
      }
      return desktop
        ? Response.json({ payload: [1, [{ list, hasMore: 0, nextOffset: 0 }]] })
        : Response.json({ data: [{ list, hasMore: 0 }] });
    }
    if (values.get('act') === 'reload_audio') {
      if (desktop && this.rateLimitFailures > 0) {
        this.rateLimitFailures -= 1;
        return Response.json({ payload: ['8', ['"no_audios"', 'false', '""']] });
      }
      if (desktop && !this.modernDesktop) return Response.json({ payload: [1, [null]] });
      const ids = (values.get('ids') ?? '').split(',').map((reference) => Number(reference.split('_')[1]));
      const tracks = ids.filter((id) => Boolean(id) && !this.omittedTracks.has(id)).map(audio);
      return desktop
        ? Response.json({ payload: [1, [tracks]] })
        : Response.json({ data: [tracks] });
    }
    throw new Error(`Unexpected request: ${url}`);
  }
}

describe('VkWebClient', () => {
  it('uses modern desktop responses and deduplicates tracks without extra reloads', async () => {
    const fake = new FakeSession();
    const client = new VkWebClient(fake, 123);
    const result = await client.scan(new OperationControl(), () => undefined);

    expect(result.tracks.map((track) => track.key).sort()).toEqual(['123_1', '123_2']);
    expect(result.libraryTrackKeys).toEqual(['123_1']);
    expect(result.playlists).toHaveLength(1);
    expect(result.playlists[0].trackKeys).toEqual(['123_1', '123_2']);
    expect(result.issues).toEqual([]);
    expect(fake.requests.some((request) => request.includes('owner_playlists'))).toBe(true);
    expect(fake.requests.some((request) => request.includes('reload_audio'))).toBe(false);
    expect(fake.requests.some((request) => request.startsWith('https://m.vk.ru/'))).toBe(false);
  }, 15_000);

  it('counts unavailable records and duplicate playlist occurrences separately', async () => {
    const client = new VkWebClient(new FakeSession(new Set(), true, 0, true), 123);
    const result = await client.scan(new OperationControl(), () => undefined);
    expect(result.tracks).toHaveLength(3);
    expect(result.tracks.find((track) => track.key === '123_3')?.unavailableReason).toBeTruthy();
    expect(result.tracks.find((track) => track.key === '123_2')?.sourceUrl).toContain('2.mp3');
    expect(result.tracks.find((track) => track.key === '123_2')?.unavailableReason).toBeUndefined();
    expect(result.stats).toMatchObject({
      libraryRecords: 1,
      totalRecords: 5,
      uniqueRecords: 3,
      availableRecords: 2,
      unavailableRecords: 1,
      duplicateRecords: 2,
      playlistsFound: 1,
      playlistsFailed: 0,
    });
    expect(result.playlists[0]).toMatchObject({ recordCount: 4, newTrackCount: 2, duplicateCount: 2, unavailableCount: 1 });
  }, 15_000);

  it('scans metadata first and resolves only requested batches', async () => {
    const client = new VkWebClient(new FakeSession(new Set([2]), false), 123);
    const result = await client.scan(new OperationControl(), () => undefined);
    expect(result.tracks.map((track) => track.key)).toEqual(['123_1', '123_2']);
    expect(result.playlists[0].trackKeys).toEqual(['123_1', '123_2']);
    expect(result.issues).toEqual([]);

    const loaded = await client.loadTracks(result.tracks.filter((track) => !track.sourceUrl), new OperationControl());
    expect(loaded.map((track) => track.key)).toEqual(['123_1']);
  }, 15_000);

  it('loads one accessible track by its public link', async () => {
    const client = new VkWebClient(new FakeSession(), 123);
    const track = await client.getTrackByLink('audio123_9', new OperationControl());
    expect(track.key).toBe('123_9');
    expect(track.sourceUrl).toContain('9.mp3');
  }, 15_000);

  it('waits and retries the same group after no_audios rate limiting', async () => {
    vi.useFakeTimers();
    try {
      const client = new VkWebClient(new FakeSession(new Set(), true, 1), 123);
      const notices: string[] = [];
      const pending = client.loadTracks([{ ownerId: 123, id: 1, actionHash: 'a', urlHash: 'u' }], new OperationControl(), undefined, (message) => notices.push(message));
      await vi.advanceTimersByTimeAsync(60_000);
      const tracks = await pending;
      expect(tracks.map((track) => track.key)).toEqual(['123_1']);
      expect(notices.some((message) => message.includes('ограничил выдачу'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);
});
