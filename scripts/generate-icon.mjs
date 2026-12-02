import { mkdir, writeFile } from 'node:fs/promises';

const size = 256;
const bytesPerPixel = 4;
const pixels = Buffer.alloc(size * size * bytesPerPixel);

function blendPixel(x, y, red, green, blue, alpha) {
  if (x < 0 || y < 0 || x >= size || y >= size || alpha <= 0) return;
  const offset = ((size - 1 - y) * size + x) * bytesPerPixel;
  const amount = Math.min(1, alpha);
  const oldAlpha = pixels[offset + 3] / 255;
  const outputAlpha = amount + oldAlpha * (1 - amount);
  if (!outputAlpha) return;
  for (const [index, color] of [[0, blue], [1, green], [2, red]]) {
    const old = pixels[offset] / 255;
    pixels[offset] = Math.round(((color / 255 * amount + old * oldAlpha * (1 - amount)) / outputAlpha) * 255);
  }
  pixels[offset + 3] = Math.round(outputAlpha * 255);
}

function circle(x, y, centerX, centerY, radius, color) {
  const distance = Math.hypot(x + 0.5 - centerX, y + 0.5 - centerY);
  if (distance <= radius + 1) blendPixel(x, y, ...color, radius + 0.5 - distance);
}

function rectangle(x, y, left, top, right, bottom, color) {
  const distance = Math.min(x - left + 1, right - x, y - top + 1, bottom - y);
  if (distance >= 0) blendPixel(x, y, ...color, Math.min(1, distance + 0.5));
}

for (let y = 0; y < size; y += 1) {
  for (let x = 0; x < size; x += 1) {
    const cornerX = x < 54 ? 54 : x > 202 ? 202 : x;
    const cornerY = y < 54 ? 54 : y > 202 ? 202 : y;
    const distance = Math.hypot(x - cornerX, y - cornerY);
    const alpha = Math.min(1, 54.5 - distance);
    if (alpha > 0) {
      const ratio = (x + y) / 510;
      blendPixel(x, y, Math.round(18 - ratio * 8), Math.round(126 - ratio * 52), Math.round(255 - ratio * 38), alpha);
    }
  }
}

// Белая музыкальная нота и небольшая стрелка вниз — локальная копия музыки.
for (let y = 45; y < 215; y += 1) {
  for (let x = 45; x < 215; x += 1) {
    rectangle(x, y, 137, 57, 154, 172, [255, 255, 255]);
    rectangle(x, y, 137, 57, 199, 75, [255, 255, 255]);
    for (let step = 0; step < 37; step += 1) {
      rectangle(x, y, 181 + step, 57 + step, 199 + step, 75 + step, [255, 255, 255]);
    }
    circle(x, y, 116, 176, 39, [255, 255, 255]);
    circle(x, y, 178, 165, 35, [255, 255, 255]);
  }
}

const andStride = Math.ceil(size / 32) * 4;
const andMask = Buffer.alloc(andStride * size);
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(1, 4);
const entry = Buffer.alloc(16);
entry.writeUInt8(0, 0); // 256 px
entry.writeUInt8(0, 1); // 256 px
entry.writeUInt16LE(1, 4);
entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(40 + pixels.length + andMask.length, 8);
entry.writeUInt32LE(22, 12);
const bitmap = Buffer.alloc(40);
bitmap.writeUInt32LE(40, 0);
bitmap.writeInt32LE(size, 4);
bitmap.writeInt32LE(size * 2, 8);
bitmap.writeUInt16LE(1, 12);
bitmap.writeUInt16LE(32, 14);
bitmap.writeUInt32LE(pixels.length, 20);

const output = new URL('../build/icon.ico', import.meta.url);
await mkdir(new URL('../build/', import.meta.url), { recursive: true });
await writeFile(output, Buffer.concat([header, entry, bitmap, pixels, andMask]));
console.log('Generated build/icon.ico');
