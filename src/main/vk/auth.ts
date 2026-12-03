import { BrowserWindow, session, type Session } from 'electron';
import { OperationCancelledError, UserFacingError, VkAccessError, VkAuthRequiredError } from '../errors';
import { normalizeProfileUrl, type ProfileTarget } from './profile-url';

export interface AuthorizedAccount {
  id: number;
  profileUrl: string;
  displayName: string | null;
}

interface InspectedPage {
  accountId: number | null;
  pageOwnerId: number | null;
  title: string | null;
  url: string;
}

const INSPECT_PAGE_SCRIPT = `(() => {
  const positiveInteger = (value) => {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  };
  const firstInteger = (...values) => {
    for (const value of values) {
      const result = positiveInteger(value);
      if (result !== null) return result;
    }
    return null;
  };
  let accountId = null;
  let pageOwnerId = null;
  try {
    accountId = firstInteger(
      window.vk && window.vk.id,
      window.vk && window.vk.userId,
      window.cur && window.cur.userId,
      window.cur && window.cur.user_id,
      window.__INITIAL_STATE__ && window.__INITIAL_STATE__.viewerId
    );
    pageOwnerId = firstInteger(
      window.cur && window.cur.oid,
      window.cur && window.cur.ownerId,
      window.cur && window.cur.owner_id,
      window.__INITIAL_STATE__ && window.__INITIAL_STATE__.ownerId
    );
  } catch (_) {}
  return {
    accountId,
    pageOwnerId,
    title: document.title || null,
    url: location.href
  };
})()`;

function isVkUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host === 'vk.ru' || host.endsWith('.vk.ru') || host === 'vk.com' || host.endsWith('.vk.com');
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new UserFacingError(message)), milliseconds);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export class VkAuthService {
  private readonly vkSession: Session;
  private loginWindow: BrowserWindow | null = null;
  private loginInProgress = false;
  private authenticationCancelled = false;
  private readonly windows = new Set<BrowserWindow>();

  constructor() {
    this.vkSession = session.fromPartition('persist:vk-music-backup');
  }

  get session(): Session {
    return this.vkSession;
  }

  async authenticate(input: string | ProfileTarget): Promise<AuthorizedAccount> {
    const target = typeof input === 'string' ? normalizeProfileUrl(input) : input;
    this.authenticationCancelled = false;
    if (this.loginInProgress) {
      throw new UserFacingError('Окно входа уже открыто. Завершите авторизацию в нём.');
    }

    const hasSession = await this.hasSessionCookie();
    this.throwIfAuthenticationCancelled();
    if (hasSession) {
      try {
        const account = await this.verifySession(target);
        this.throwIfAuthenticationCancelled();
        return account;
      } catch (error) {
        if (this.authenticationCancelled) throw new OperationCancelledError();
        if (error instanceof VkAccessError) throw error;
        // Сохранённая сессия могла устареть: в этом случае открываем обычное окно входа.
      }
    }

    if (this.authenticationCancelled) throw new OperationCancelledError();
    return this.openLoginWindow(target);
  }

  cancelAuthentication(): void {
    this.authenticationCancelled = true;
    for (const window of this.windows) {
      if (!window.isDestroyed()) window.destroy();
    }
    this.windows.clear();
    this.loginWindow = null;
    this.loginInProgress = false;
  }

  async logout(): Promise<void> {
    this.cancelAuthentication();
    await this.vkSession.clearStorageData();
    await this.vkSession.clearCache();
  }

  async flushSession(): Promise<void> {
    await this.vkSession.cookies.flushStore();
  }

  private async hasSessionCookie(): Promise<boolean> {
    const groups = await Promise.all([
      this.vkSession.cookies.get({ url: 'https://vk.ru/' }),
      this.vkSession.cookies.get({ url: 'https://vk.com/' }),
    ]);
    return groups.flat().some((cookie) => /^remixsid6?$/.test(cookie.name) && Boolean(cookie.value));
  }

  private async verifySession(target: ProfileTarget): Promise<AuthorizedAccount> {
    this.throwIfAuthenticationCancelled();
    const window = this.createVkWindow(false);
    try {
      const targetPage = await this.loadAndInspect(window, target.url);
      this.throwIfAuthenticationCancelled();
      const targetId = target.id ?? targetPage.pageOwnerId;
      if (!targetId) {
        if (!(await this.hasSessionCookie())) throw new VkAuthRequiredError();
        throw new UserFacingError('Не удалось определить ID профиля. Откройте профиль в VK и скопируйте ссылку ещё раз.');
      }

      let accountId = targetPage.accountId;
      if (!accountId) {
        const ownAudioPage = await this.loadAndInspect(window, 'https://vk.ru/audios');
        this.throwIfAuthenticationCancelled();
        accountId = ownAudioPage.accountId ?? ownAudioPage.pageOwnerId;
      }
      if (!accountId) throw new VkAuthRequiredError();
      if (accountId !== targetId) {
        throw new VkAccessError(
          `Ссылка принадлежит профилю ID ${targetId}, а вы авторизованы как ID ${accountId}. Выйдите из VK в приложении и войдите в нужный аккаунт.`,
        );
      }

      this.throwIfAuthenticationCancelled();
      await this.vkSession.cookies.flushStore();
      this.throwIfAuthenticationCancelled();
      return {
        id: accountId,
        profileUrl: `https://vk.ru/id${accountId}`,
        displayName: cleanProfileTitle(targetPage.title),
      };
    } finally {
      if (!window.isDestroyed()) window.destroy();
    }
  }

  private async loadAndInspect(window: BrowserWindow, url: string): Promise<InspectedPage> {
    try {
      await withTimeout(
        window.loadURL(url),
        30_000,
        'Страница VK не ответила. Проверьте подключение к интернету.',
      );
      let inspected = await window.webContents.executeJavaScript(INSPECT_PAGE_SCRIPT, true) as InspectedPage;
      if (!inspected.accountId && !inspected.pageOwnerId) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        inspected = await window.webContents.executeJavaScript(INSPECT_PAGE_SCRIPT, true) as InspectedPage;
      }
      if (!isVkUrl(inspected.url)) {
        throw new UserFacingError('VK перенаправил окно на внешний сайт. Переход заблокирован для безопасности.');
      }
      const location = inspected.url.toLowerCase();
      if (location.includes('challenge') || location.includes('captcha')) {
        throw new UserFacingError('VK запросил проверку безопасности. Выполните её в открытом окне.');
      }
      return inspected;
    } catch (error) {
      if (error instanceof UserFacingError) throw error;
      throw new VkAuthRequiredError('Не удалось проверить сессию VK. Войдите ещё раз.');
    }
  }

  private async openLoginWindow(target: ProfileTarget): Promise<AuthorizedAccount> {
    this.loginInProgress = true;
    const window = this.createVkWindow(true);
    this.loginWindow = window;

    return new Promise<AuthorizedAccount>((resolve, reject) => {
      let settled = false;
      let checking = false;
      let failedChecks = 0;
      let timeout: NodeJS.Timeout | undefined;

      const cleanup = () => {
        clearInterval(interval);
        if (timeout) clearTimeout(timeout);
        if (!window.isDestroyed()) {
          if (!window.webContents.isDestroyed()) window.webContents.removeListener('dom-ready', check);
          window.removeListener('closed', onClosed);
        }
        if (this.loginWindow === window) this.loginWindow = null;
        this.loginInProgress = false;
      };
      const succeed = (account: AuthorizedAccount) => {
        if (settled) return;
        if (this.authenticationCancelled) {
          fail(new OperationCancelledError());
          return;
        }
        settled = true;
        cleanup();
        if (!window.isDestroyed()) window.close();
        resolve(account);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!window.isDestroyed()) window.close();
        reject(error);
      };
      const onClosed = () => {
        if (!settled) {
          settled = true;
          cleanup();
          this.loginInProgress = false;
          reject(this.authenticationCancelled
            ? new OperationCancelledError()
            : new UserFacingError('Окно входа закрыто. Авторизация не завершена.'));
        }
      };
      const check = async () => {
        if (settled || checking) return;
        checking = true;
        try {
          if (await this.hasSessionCookie()) {
            const account = await this.verifySession(target);
            succeed(account);
          }
        } catch (error) {
          failedChecks += 1;
          if (error instanceof OperationCancelledError || error instanceof VkAccessError || failedChecks >= 4) {
            fail(error instanceof Error ? error : new UserFacingError('Не удалось завершить вход VK.'));
          }
        } finally {
          checking = false;
        }
      };
      const interval = setInterval(check, 2500);
      window.webContents.on('dom-ready', check);
      window.on('closed', onClosed);
      window.webContents.once('did-finish-load', check);
      timeout = setTimeout(() => {
        if (!settled) fail(new UserFacingError('Время ожидания авторизации истекло. Попробуйте войти ещё раз.'));
      }, 15 * 60 * 1000);
      timeout.unref();
      window.loadURL(target.url).catch((error) => fail(
        error instanceof Error ? error : new UserFacingError('Не удалось открыть страницу входа VK.'),
      ));
    });
  }

  private throwIfAuthenticationCancelled(): void {
    if (this.authenticationCancelled) throw new OperationCancelledError();
  }

  private createVkWindow(visible: boolean): BrowserWindow {
    const window = new BrowserWindow({
      width: 1100,
      height: 800,
      show: visible,
      title: 'Вход в VK — VK Music Backup',
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        session: this.vkSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
      },
    });
    this.windows.add(window);
    window.once('closed', () => this.windows.delete(window));
    window.webContents.setAudioMuted(true);
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (isVkUrl(url)) void window.loadURL(url);
      return { action: 'deny' };
    });
    const blockExternalNavigation = (event: Electron.Event, url: string) => {
      if (!isVkUrl(url)) event.preventDefault();
    };
    window.webContents.on('will-navigate', blockExternalNavigation);
    window.webContents.on('will-redirect', blockExternalNavigation);
    return window;
  }
}

function cleanProfileTitle(title: string | null): string | null {
  if (!title) return null;
  const cleaned = title.replace(/\s*[|—-]\s*(?:ВКонтакте|VK)\s*$/i, '').trim();
  return cleaned.slice(0, 160) || null;
}
