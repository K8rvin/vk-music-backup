import { BrowserWindow, dialog, shell } from 'electron';
import path from 'node:path';
import type {
  PublicState,
  Snapshot,
  StartRequest,
  SingleDownloadRequest,
  TrackStatusEvent,
  TrackView,
} from '../shared/contracts';
import { DownloadService } from './downloader';
import { OperationCancelledError, publicError, UserFacingError } from './errors';
import { OperationControl } from './operation-control';
import type { AppSettings } from './settings';
import { SettingsStore } from './settings';
import { VkAuthService } from './vk/auth';
import { VkWebClient } from './vk/client';
import type { ScanResult, Track } from './vk/models';
import { normalizeProfileUrl } from './vk/profile-url';
import { normalizeAudioLink } from './vk/audio-link';
import { estimateRequiredBytes, formatDiskBytes, getFreeDiskSpace } from './files/disk-space';
import { DONATION_NOTICE, PUBLIC_CONFIG } from '../shared/public-config';

export class BackupController {
  private state: PublicState;
  private tracks: TrackView[] = [];
  private trackViews = new Map<string, TrackView>();
  private control: OperationControl | null = null;
  private pausedFrom: 'scanning' | 'downloading' = 'downloading';
  private lastProgressSent = 0;

  constructor(
    private readonly auth: VkAuthService,
    private readonly settingsStore: SettingsStore,
    settings: AppSettings,
    private readonly getWindow: () => BrowserWindow | null,
    appVersion: string,
  ) {
    this.state = {
      appVersion,
      donation: { ...PUBLIC_CONFIG.donation },
      donationNotice: DONATION_NOTICE,
      authStatus: 'signed-out',
      accountId: null,
      operation: 'idle',
      profileUrl: settings.profileUrl,
      outputDir: settings.outputDir,
      message: 'Вставьте ссылку на профиль, войдите в VK и выберите папку.',
      totalTracks: 0,
      rawTrackRecords: 0,
      duplicateTracks: 0,
      unavailableTracks: 0,
      processedTracks: 0,
      downloadedTracks: 0,
      skippedTracks: 0,
      failedTracks: 0,
      currentTrackKey: null,
      currentTrackName: null,
      currentReceivedBytes: 0,
      currentTotalBytes: 0,
    };
  }

  snapshot(): Snapshot {
    return { state: { ...this.state }, tracks: this.tracks.map((track) => ({ ...track })) };
  }

  async login(profileUrl: string): Promise<PublicState> {
    this.assertIdle();
    const target = normalizeProfileUrl(profileUrl);
    this.state.profileUrl = target.url;
    this.state.operation = 'authenticating';
    this.state.authStatus = 'signing-in';
    this.state.message = 'Завершите вход в открывшемся окне VK. Пароль приложению не передаётся.';
    this.publishState();

    try {
      const account = await this.auth.authenticate(target);
      this.setAccount(account.id, account.profileUrl);
      this.state.operation = 'idle';
      this.state.message = `Вход выполнен. ID профиля: ${account.id}. Можно начинать скачивание.`;
    } catch (error) {
      this.state.operation = error instanceof OperationCancelledError ? 'cancelled' : 'idle';
      this.state.authStatus = error instanceof OperationCancelledError ? 'signed-out' : 'error';
      this.state.message = error instanceof OperationCancelledError
        ? 'Вход отменён. Скачанные ранее файлы сохранены.'
        : publicError(error, 'Не удалось войти в VK.');
    }
    this.publishState();
    await this.saveSettings();
    return { ...this.state };
  }

  async logout(): Promise<PublicState> {
    this.assertIdle();
    await this.auth.logout();
    this.state.authStatus = 'signed-out';
    this.state.accountId = null;
    this.state.operation = 'idle';
    this.state.message = 'Вы вышли из VK. Локальная сессия удалена; скачанные файлы сохранены.';
    this.publishState();
    return { ...this.state };
  }

  async chooseOutput(outputDir: string): Promise<PublicState> {
    if (!path.isAbsolute(outputDir)) throw new UserFacingError('Выберите локальную папку для скачивания.');
    this.state.outputDir = outputDir;
    await this.saveSettings();
    this.publishState();
    return { ...this.state };
  }

  async start(request: StartRequest): Promise<PublicState> {
    return this.startInternal(request, null);
  }

  async startSingle(request: SingleDownloadRequest): Promise<PublicState> {
    return this.startInternal(request, normalizeAudioLink(request.audioUrl).url);
  }

  private async startInternal(request: StartRequest, audioLink: string | null): Promise<PublicState> {
    this.assertIdle();
    const target = normalizeProfileUrl(request.profileUrl);
    if (!path.isAbsolute(request.outputDir)) {
      throw new UserFacingError('Выберите папку для сохранения музыки.');
    }
    this.state.profileUrl = target.url;
    this.state.outputDir = path.normalize(request.outputDir);
    this.resetProgress();
    this.tracks = [];
    this.trackViews.clear();
    this.publishTracks();
    this.control = new OperationControl();
    this.state.operation = 'authenticating';
    this.state.authStatus = 'signing-in';
    this.state.message = 'Проверка авторизации VK…';
    this.publishState();
    try {
      await this.saveSettings();
    } catch (error) {
      this.control = null;
      this.state.operation = 'error';
      this.state.message = publicError(error, 'Не удалось сохранить настройки.');
      this.publishState();
      throw error;
    }

    void this.run(target.url, audioLink).catch((error) => {
      this.state.operation = 'error';
      this.state.message = publicError(error);
      this.publishState();
    });
    return { ...this.state };
  }

  pause(): PublicState {
    if (!this.control || (this.state.operation !== 'scanning' && this.state.operation !== 'downloading')) {
      throw new UserFacingError('Сейчас нет операции, которую можно приостановить.');
    }
    this.pausedFrom = this.state.operation;
    this.control.pause();
    this.state.operation = 'paused';
    this.state.message = 'Пауза. Текущий сетевой запрос завершится, затем операция остановится.';
    this.publishState();
    return { ...this.state };
  }

  resume(): PublicState {
    if (!this.control || this.state.operation !== 'paused') {
      throw new UserFacingError('Скачивание не находится на паузе.');
    }
    this.control.resume();
    this.state.operation = this.pausedFrom;
    this.state.message = this.pausedFrom === 'scanning' ? 'Сканирование продолжено.' : 'Скачивание продолжено.';
    this.publishState();
    return { ...this.state };
  }

  cancel(): PublicState {
    if (!['authenticating', 'scanning', 'downloading', 'paused'].includes(this.state.operation)) {
      throw new UserFacingError('Сейчас нет активной операции.');
    }
    if (!this.control && this.state.operation === 'authenticating') {
      this.auth.cancelAuthentication();
      return { ...this.state };
    }
    if (!this.control) throw new UserFacingError('Сейчас нет активной операции.');
    if (this.state.operation === 'authenticating') this.auth.cancelAuthentication();
    this.control.cancel();
    this.state.message = 'Отмена операции…';
    this.publishState();
    return { ...this.state };
  }

  async openOutputDirectory(): Promise<string | null> {
    if (!this.state.outputDir) return 'Папка не выбрана.';
    const result = await shell.openPath(this.state.outputDir);
    return result || null;
  }

  private async run(profileUrl: string, audioLink: string | null): Promise<void> {
    const control = this.control;
    if (!control) return;

    try {
      control.throwIfCancelled();
      const account = await this.auth.authenticate(profileUrl);
      control.throwIfCancelled();
      this.setAccount(account.id, account.profileUrl);
      this.state.operation = 'scanning';
      this.state.message = 'Сканирование музыки и плейлистов…';
      this.publishState();

      const client = new VkWebClient(this.auth.session, account.id);
      let scan: ScanResult;
      if (audioLink) {
        this.state.message = 'Получение аудиозаписи по ссылке…';
        this.publishState();
        const track = await client.getTrackByLink(audioLink, control);
        scan = {
          accountId: account.id,
          tracks: [track],
          libraryTrackKeys: [],
          playlists: [],
          issues: [],
          stats: {
            libraryRecords: 0,
            totalRecords: 1,
            uniqueRecords: 1,
            availableRecords: track.unavailableReason ? 0 : 1,
            unavailableRecords: track.unavailableReason ? 1 : 0,
            duplicateRecords: 0,
            playlistsFound: 0,
            playlistsFailed: 0,
          },
          skipPlaylists: true,
        };
      } else {
        scan = await client.scan(control, (progress) => {
          if (this.state.operation !== 'paused') {
            this.state.message = progress.message;
            this.state.totalTracks = progress.discovered;
            this.publishState();
          }
        });
      }
      await control.checkpoint();
      if (!audioLink) await this.confirmMassDownloadSpace(scan);

      this.tracks = scan.tracks.map((track) => ({
        key: track.key,
        artist: track.artist,
        title: track.title,
        duration: track.duration,
        status: track.unavailableReason ? 'unavailable' : 'pending',
      }));
      this.trackViews = new Map(this.tracks.map((track) => [track.key, track]));
      this.state.totalTracks = scan.tracks.length;
      this.state.rawTrackRecords = scan.stats?.totalRecords ?? scan.tracks.length;
      this.state.duplicateTracks = scan.stats?.duplicateRecords ?? 0;
      this.state.unavailableTracks = scan.stats?.unavailableRecords ?? scan.tracks.filter((track) => track.unavailableReason).length;
      this.state.processedTracks = 0;
      this.state.currentTrackKey = null;
      this.state.currentTrackName = null;
      this.state.operation = 'downloading';
      this.state.message = scan.tracks.length
        ? `Найдено уникальных треков: ${scan.tracks.length}. Начинаем скачивание.`
        : 'В вашей коллекции и плейлистах не найдено доступных треков.';
      this.publishTracks();
      this.publishState();

      const downloader = new DownloadService(client);
      const summary = await downloader.download(scan, this.state.outputDir, account.profileUrl, control, {
        onMessage: (message) => {
          this.state.message = message;
          this.publishState();
        },
        onTrackStart: (track) => this.trackStarted(track),
        onTrackBytes: (track, received, total) => this.trackBytes(track, received, total),
        onTrackFinished: (track, status, error) => this.trackFinished(track, status, error),
        onProgress: (progress) => {
          this.state.processedTracks = progress.processed;
          this.state.downloadedTracks = progress.downloaded;
          this.state.skippedTracks = progress.skipped;
          this.state.failedTracks = progress.failed;
          this.state.unavailableTracks = Math.max(this.state.unavailableTracks, progress.unavailable);
          this.publishState();
        },
      });

      await control.checkpoint();
      this.state.operation = 'completed';
      this.state.currentTrackKey = null;
      this.state.currentTrackName = null;
      this.state.currentReceivedBytes = 0;
      this.state.currentTotalBytes = 0;
      const unavailable = this.state.unavailableTracks;
      this.state.message = summary.failed
        ? `Готово: ${summary.downloaded} скачано, ${summary.skipped} уже было, ошибок: ${summary.failed}, недоступно в VK: ${unavailable}. Подробности — в errors.csv и unavailable.csv.`
        : unavailable
          ? `Обработка завершена: скачано ${summary.downloaded}, уже было ${summary.skipped}, недоступно в VK: ${unavailable}. Список — в unavailable.csv.`
          : `Готово! Скачано: ${summary.downloaded}; уже было на диске: ${summary.skipped}. Ошибок нет.`;
    } catch (error) {
      if (error instanceof OperationCancelledError || control.isCancelled) {
        this.state.operation = 'cancelled';
        this.state.message = 'Операция остановлена. При следующем запуске готовые файлы будут пропущены.';
      } else {
        this.state.operation = 'error';
        this.state.message = publicError(error);
      }
    } finally {
      this.control = null;
      this.state.currentTrackKey = null;
      this.state.currentTrackName = null;
      this.publishState();
    }
  }

  private async confirmMassDownloadSpace(scan: ScanResult): Promise<void> {
    const trackCount = scan.tracks.filter((track) => !track.unavailableReason).length;
    if (!trackCount) return;
    const required = estimateRequiredBytes(trackCount);
    let free: number;
    try {
      free = await getFreeDiskSpace(this.state.outputDir);
    } catch {
      const proceed = await this.showSpaceWarning(
        'Не удалось проверить свободное место',
        `Не удалось определить свободное место в папке:\n${this.state.outputDir}\n\nПримерная оценка: ${trackCount} × 20 МиБ = ${formatDiskBytes(required)}. Продолжить без проверки?`,
      );
      if (!proceed) throw new OperationCancelledError();
      return;
    }
    if (free >= required) return;

    const proceed = await this.showSpaceWarning(
      'Может не хватить места для всех треков',
      `Папка: ${this.state.outputDir}\n\nДоступных треков: ${trackCount}\nОценка: ${trackCount} × 20 МиБ = ${formatDiskBytes(required)}\nСвободно: ${formatDiskBytes(free)}\nНе хватает: ${formatDiskBytes(required - free)}\n\nПродолжить может привести к ошибкам записи. Лучше освободить место или выбрать другой диск.`,
    );
    if (!proceed) throw new OperationCancelledError();
  }

  private async showSpaceWarning(title: string, detail: string): Promise<boolean> {
    const options = {
      type: 'warning' as const,
      title,
      message: title,
      detail,
      buttons: ['Отменить', 'Продолжить всё равно'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const window = this.getWindow();
    const result = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return result.response === 1;
  }

  private setAccount(id: number, profileUrl: string): void {
    this.state.authStatus = 'signed-in';
    this.state.accountId = id;
    this.state.profileUrl = profileUrl;
  }

  private trackStarted(track: Track): void {
    this.state.currentTrackKey = track.key;
    this.state.currentTrackName = `${track.artist} — ${track.title}`;
    this.state.currentReceivedBytes = 0;
    this.state.currentTotalBytes = 0;
    this.publishTrackStatus({ key: track.key, status: 'downloading' });
    this.publishState();
  }

  private trackBytes(track: Track, received: number, total: number): void {
    if (this.state.currentTrackKey !== track.key) return;
    this.state.currentReceivedBytes = received;
    this.state.currentTotalBytes = total;
    const now = Date.now();
    if (now - this.lastProgressSent > 120) {
      this.lastProgressSent = now;
      this.publishState();
    }
  }

  private trackFinished(track: Track, status: TrackView['status'], error?: string): void {
    const view = this.trackViews.get(track.key);
    if (view) view.status = status;
    this.publishTrackStatus({ key: track.key, status, error });
  }

  private resetProgress(): void {
    this.state.totalTracks = 0;
    this.state.rawTrackRecords = 0;
    this.state.duplicateTracks = 0;
    this.state.unavailableTracks = 0;
    this.state.processedTracks = 0;
    this.state.downloadedTracks = 0;
    this.state.skippedTracks = 0;
    this.state.failedTracks = 0;
    this.state.currentTrackKey = null;
    this.state.currentTrackName = null;
    this.state.currentReceivedBytes = 0;
    this.state.currentTotalBytes = 0;
  }

  private assertIdle(): void {
    if (this.control || ['authenticating', 'scanning', 'downloading', 'paused'].includes(this.state.operation)) {
      throw new UserFacingError('Сначала завершите или отмените текущую операцию.');
    }
  }

  private async saveSettings(): Promise<void> {
    await this.settingsStore.save({
      profileUrl: this.state.profileUrl,
      outputDir: this.state.outputDir,
    });
  }

  private publishState(): void {
    this.getWindow()?.webContents.send('state:changed', { ...this.state });
  }

  private publishTracks(): void {
    this.getWindow()?.webContents.send('tracks:changed', this.tracks.map((track) => ({ ...track })));
  }

  private publishTrackStatus(event: TrackStatusEvent): void {
    this.getWindow()?.webContents.send('track:status', event);
  }
}
