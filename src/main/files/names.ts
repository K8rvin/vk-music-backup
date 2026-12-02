const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function sanitizeFileComponent(value: string, fallback = 'Аудиозапись', maxLength = 110): string {
  let result = value
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
    .trim();

  const characters = Array.from(result);
  if (characters.length > maxLength) {
    result = characters.slice(0, maxLength).join('').replace(/[ .]+$/g, '');
  }
  if (!result) result = fallback;
  if (WINDOWS_RESERVED.test(result)) result = `_${result}`;
  return result;
}

export function trackBaseName(artist: string, title: string): string {
  return sanitizeFileComponent(`${artist} - ${title}`);
}

export function uniqueFileName(baseName: string, extension: string, key: string, used: Set<string>): string {
  const normalizedExtension = extension.startsWith('.') ? extension : `.${extension}`;
  const safeBase = sanitizeFileComponent(baseName);
  let candidate = `${safeBase}${normalizedExtension}`;
  if (!used.has(candidate.toLocaleLowerCase('ru'))) {
    used.add(candidate.toLocaleLowerCase('ru'));
    return candidate;
  }

  const suffix = sanitizeFileComponent(key, 'track', 40);
  candidate = `${safeBase} [${suffix}]${normalizedExtension}`;
  if (!used.has(candidate.toLocaleLowerCase('ru'))) {
    used.add(candidate.toLocaleLowerCase('ru'));
    return candidate;
  }

  let index = 2;
  while (used.has(`${safeBase} [${suffix}-${index}]${normalizedExtension}`.toLocaleLowerCase('ru'))) {
    index += 1;
  }
  candidate = `${safeBase} [${suffix}-${index}]${normalizedExtension}`;
  used.add(candidate.toLocaleLowerCase('ru'));
  return candidate;
}
