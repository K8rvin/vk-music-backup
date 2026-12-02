import { describe, expect, it } from 'vitest';
import { VkAuthRequiredError } from '../src/main/errors';
import { audioArray } from './fixtures';
import { m3u8ToMp3, parseAudioSection, parseOwnerPlaylists, parsePlaylists, parseReloadedTracks, parseTrack } from '../src/main/vk/parser';

describe('VK audio parser', () => {
  it('parses paginated audio references', () => {
    const page = parseAudioSection(JSON.stringify({ data: [{ list: [audioArray()], hasMore: 1 }] }), 123);
    expect(page.hasMore).toBe(true);
    expect(page.references).toEqual([{
      ownerId: 123,
      id: 456,
      actionHash: 'action-hash',
      urlHash: 'url-hash',
    }]);
  });

  it('supports the modern desktop payload and nextOffset pagination', () => {
    const page = parseAudioSection(JSON.stringify({
      payload: [1, [{ list: [audioArray()], hasMore: 1, nextOffset: 2000 }]],
    }), 123);
    expect(page.transport).toBe('desktop');
    expect(page.tracks).toHaveLength(1);
    expect(page.nextOffset).toBe(2000);
    expect(parseReloadedTracks(JSON.stringify({ payload: [1, [[audioArray()]]] }), 123)).toHaveLength(1);
  });

  it('classifies navigation responses without exposing the destination', () => {
    expect(() => parseReloadedTracks(JSON.stringify({ location: 'https://id.vk.ru/login?secret=1', type: 'nav' }), 123))
      .toThrow(VkAuthRequiredError);
    expect(() => parseReloadedTracks(JSON.stringify({ location: '/music/catalog/private-token', type: 0 }), 123))
      .toThrow('категория=music');
  });

  it('does not mistake track titles for rate-limit errors', () => {
    const value = audioArray();
    value[3] = 'Too Many';
    value[4] = 'Rate Limit';
    expect(parseReloadedTracks(JSON.stringify({ payload: [1, [[value]]] }), 123)).toHaveLength(1);
  });

  it('keeps metadata for an unavailable grey track without hashes', () => {
    const grey = audioArray();
    grey[2] = '';
    grey[13] = '';
    const track = parseTrack(grey, 123)!;
    expect(track.key).toBe('123_456');
    expect(track.artist).toBe('Исполнитель');
    expect(track.title).toContain('Название');
    expect(track.unavailableReason).toContain('не предоставляет');
    expect(track.sourceUrl).toBe('');
  });

  it('decodes text, metadata and tracks', () => {
    const track = parseTrack(audioArray(), 123)!;
    expect(track.key).toBe('123_456');
    expect(track.artist).toBe('Исполнитель');
    expect(track.title).toBe('Название & трека');
    expect(track.duration).toBe(215);
    expect(track.coverUrl).toContain('cover.jpg');
    const tracks = parseReloadedTracks(JSON.stringify({ data: [[audioArray()]] }), 123);
    expect(tracks).toHaveLength(1);
  });

  it('isolates a malformed track URL instead of failing the whole collection', () => {
    const malformed = audioArray();
    malformed[2] = 'https://vk.ru/audio_api_unavailable?extra=broken';
    const track = parseTrack(malformed, 123)!;
    expect(track.sourceUrl).toBe('');
    expect(track.sourceError).toContain('обновление');
  });

  it('creates a direct MP3 candidate from an HLS URL', () => {
    const source = 'https://cs.vkuseraudio.net/p1/abcdef/audios/012345/index.m3u8?extra=1';
    expect(m3u8ToMp3(source)).toBe('https://cs.vkuseraudio.net/p1/audios/012345.mp3?extra=1');
    expect(m3u8ToMp3('https://audio.example/file.mp3')).toBeNull();
  });

  it('uses a typed audio stream even when its URL has no extension', () => {
    const value = audioArray();
    value[2] = '';
    value[12] = JSON.stringify({ audio_streams: [{ type: 'hls', url: 'https://okcdn.example/playlist' }] });
    const track = parseTrack(value, 123)!;
    expect(track.directUrl).toBe('https://okcdn.example/playlist');
    expect(track.streamType).toBe('hls');
  });

  it('parses modern owner_playlists including original playlist identity', () => {
    const page = parseOwnerPlaylists(JSON.stringify({ payload: [1, [[{
      owner_id: 123, id: 7, title: 'Дорога', author_name: 'Я', access_hash: 'abc',
      original_identity: { owner_id: 456, playlist_id: 8 },
    }], 1]] }));
    expect(page.total).toBe(1);
    expect(page.playlists[0]).toMatchObject({ ownerId: 123, id: 7, originalOwnerId: 456, originalId: 8 });
  });

  it('parses playlists and access hashes', () => {
    const html = `<div class="audioPlaylistsPage__item">
      <a class="audioPlaylistsPage__itemLink" href="/audio?act=audio_playlist123_7&amp;access_hash=abc123"></a>
      <div class="audioPlaylistsPage__title">Дорога</div>
      <div class="audioPlaylistsPage__author">Мой плейлист</div>
    </div>`;
    expect(parsePlaylists(html, 123)).toMatchObject([{ id: 7, ownerId: 123, title: 'Дорога', accessHash: 'abc123' }]);
  });
});
