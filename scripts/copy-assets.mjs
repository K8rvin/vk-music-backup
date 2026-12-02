import { copyFile, mkdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const destination = new URL('../dist/renderer/', import.meta.url);

await mkdir(destination, { recursive: true });
await Promise.all(
  ['index.html', 'styles.css'].map((file) =>
    copyFile(new URL(`../src/renderer/${file}`, import.meta.url), new URL(file, destination)),
  ),
);
