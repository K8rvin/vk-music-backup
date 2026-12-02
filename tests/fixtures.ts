export function audioArray(id = 456, ownerId = 123, url = 'https://audio.example/track.mp3'): unknown[] {
  const audio: unknown[] = [];
  audio[0] = id;
  audio[1] = ownerId;
  audio[2] = url;
  audio[3] = ' Название &amp; трека ';
  audio[4] = '<b>Исполнитель</b>';
  audio[5] = 215;
  audio[13] = 'x/y/action-hash/z/w/url-hash/end';
  audio[14] = 'https://img.example/cover.jpg,https://img.example/cover-2.jpg';
  return audio;
}
