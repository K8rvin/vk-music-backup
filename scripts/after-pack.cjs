const fs = require('node:fs/promises');
const path = require('node:path');

/** Удаляет только неиспользуемые языковые pak-файлы Electron. */
module.exports = async function afterPack(context) {
  const localesDirectory = path.join(context.appOutDir, 'locales');
  const keep = new Set(['ru.pak', 'en-US.pak']);
  let entries;
  try {
    entries = await fs.readdir(localesDirectory, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.pak') && !keep.has(entry.name))
    .map((entry) => fs.unlink(path.join(localesDirectory, entry.name))));
};

module.exports.default = module.exports;
