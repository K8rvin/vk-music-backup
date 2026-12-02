import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './files/atomic';

export interface AppSettings {
  profileUrl: string;
  outputDir: string;
}

export class SettingsStore {
  private readonly filePath: string;

  constructor(userDataDir: string, private readonly defaults: AppSettings) {
    this.filePath = path.join(userDataDir, 'settings.json');
  }

  async load(): Promise<AppSettings> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as Partial<AppSettings>;
      return {
        profileUrl: typeof parsed.profileUrl === 'string' ? parsed.profileUrl : '',
        outputDir: typeof parsed.outputDir === 'string' && path.isAbsolute(parsed.outputDir)
          ? parsed.outputDir
          : this.defaults.outputDir,
      };
    } catch {
      return { ...this.defaults };
    }
  }

  async save(settings: AppSettings): Promise<void> {
    await writeFileAtomic(this.filePath, JSON.stringify(settings, null, 2));
  }
}
