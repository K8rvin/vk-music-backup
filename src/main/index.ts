import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { app, BrowserWindow, clipboard, dialog, ipcMain, session, type IpcMainInvokeEvent } from 'electron';
import { BackupController } from './controller';
import { resolveFfmpegPath } from './downloader';
import { publicError, UserFacingError } from './errors';
import { SettingsStore } from './settings';
import { VkAuthService } from './vk/auth';
import { PUBLIC_CONFIG } from '../shared/public-config';

let mainWindow: BrowserWindow | null = null;
let controller: BackupController;
let authService: VkAuthService;

if (process.argv.includes('--smoke-test')) {
  app.setPath('userData', path.join(app.getPath('temp'), 'vk-music-backup-smoke'));
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();

async function createApplication(): Promise<void> {
  app.setAppUserModelId('local.vkmusicbackup');
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  authService = new VkAuthService();
  authService.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  const defaultOutput = path.join(app.getPath('music'), 'VK Music Backup');
  const settingsStore = new SettingsStore(app.getPath('userData'), { profileUrl: '', outputDir: defaultOutput });
  const settings = await settingsStore.load();
  controller = new BackupController(authService, settingsStore, settings, () => mainWindow, app.getVersion());

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 920,
    minHeight: 680,
    show: false,
    title: 'VK Music Backup',
    backgroundColor: '#f4f6fb',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: process.argv.includes('--dev'),
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (process.platform !== 'darwin') app.quit();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  await mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  if (process.argv.includes('--smoke-test')) {
    const result = await mainWindow.webContents.executeJavaScript(`({
      title: document.title,
      apiAvailable: typeof window.vkBackup === 'object',
      startButton: Boolean(document.getElementById('start-button')),
      aboutWorks: (() => {
        const dialog = document.getElementById('about-dialog');
        document.getElementById('about-button')?.click();
        const works = dialog instanceof HTMLDialogElement && dialog.open;
        if (dialog instanceof HTMLDialogElement) dialog.close();
        return works;
      })(),
      donationWorks: (() => {
        const button = document.getElementById('donate-button');
        const dialog = document.getElementById('about-dialog');
        const card = document.getElementById('donation-card-number');
        if (!button || button.classList.contains('hidden')) return false;
        button.click();
        const works = dialog instanceof HTMLDialogElement && dialog.open
          && Boolean(card && card.textContent && card.textContent.trim().length > 0);
        if (dialog instanceof HTMLDialogElement) dialog.close();
        return works;
      })()
    })`, true);
    if (!result.apiAvailable || !result.startButton || !result.aboutWorks || result.title !== 'VK Music Backup') {
      throw new Error('Smoke test: renderer did not initialize correctly.');
    }
    if (PUBLIC_CONFIG.donation.enabled && !result.donationWorks) {
      throw new Error('Smoke test: donation dialog is not configured correctly.');
    }
    const ffmpeg = resolveFfmpegPath();
    const ffmpegCheck = spawnSync(ffmpeg, ['-version'], { timeout: 20_000 });
    if (!existsSync(ffmpeg) || ffmpegCheck.status !== 0) {
      throw new Error('Smoke test: bundled FFmpeg is unavailable.');
    }
    console.log(`Smoke test OK: ${result.title}; FFmpeg OK`);
    if (process.env.VK_BACKUP_SCREENSHOT) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const image = await mainWindow.webContents.capturePage();
      await writeFile(process.env.VK_BACKUP_SCREENSHOT, image.toPNG());
    }
    mainWindow.destroy();
    return;
  }

  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

function handle(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new UserFacingError('Вызов отклонён: неизвестное окно приложения.');
    }
    return listener(event, ...args);
  });
}

function registerIpc(): void {
  handle('app:snapshot', () => controller.snapshot());
  handle('dialog:choose-output', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Папка для музыки VK',
      defaultPath: controller.snapshot().state.outputDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    await controller.chooseOutput(result.filePaths[0]);
    return result.filePaths[0];
  });
  handle('auth:login', (_event, profileUrl: unknown) => {
    assertString(profileUrl);
    return controller.login(profileUrl);
  });
  handle('auth:logout', () => controller.logout());
  handle('download:start', (_event, request: unknown) => {
    if (!request || typeof request !== 'object') throw new UserFacingError('Некорректные параметры запуска.');
    const value = request as Record<string, unknown>;
    assertString(value.profileUrl);
    assertString(value.outputDir);
    return controller.start({ profileUrl: value.profileUrl, outputDir: value.outputDir });
  });
  handle('download:single', (_event, request: unknown) => {
    if (!request || typeof request !== 'object') throw new UserFacingError('Некорректные параметры ссылки.');
    const value = request as Record<string, unknown>;
    assertString(value.profileUrl);
    assertString(value.outputDir);
    assertString(value.audioUrl);
    return controller.startSingle({ profileUrl: value.profileUrl, outputDir: value.outputDir, audioUrl: value.audioUrl });
  });
  handle('app:copy-donation-card', () => {
    if (!PUBLIC_CONFIG.donation.enabled || !PUBLIC_CONFIG.donation.cardNumber) {
      throw new UserFacingError('Реквизиты поддержки пока не настроены.');
    }
    clipboard.writeText(PUBLIC_CONFIG.donation.cardNumber);
  });
  handle('download:pause', () => controller.pause());
  handle('download:resume', () => controller.resume());
  handle('download:cancel', () => controller.cancel());
  handle('shell:open-output', async () => {
    const error = await controller.openOutputDirectory();
    if (error) throw new UserFacingError(`Не удалось открыть папку: ${publicError(error)}`);
    return null;
  });
}

function assertString(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw new UserFacingError('Некорректные данные от интерфейса.');
}

if (singleInstance) {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    registerIpc();
    return createApplication();
  }).catch((error) => {
    dialog.showErrorBox('VK Music Backup', publicError(error, 'Не удалось запустить приложение.'));
    app.quit();
  });
  app.on('window-all-closed', () => {
    void authService?.flushSession();
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createApplication();
  });
  app.on('before-quit', () => {
    void authService?.flushSession();
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});
