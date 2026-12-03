import { describe, expect, it, vi } from 'vitest';

const electronMock = vi.hoisted(() => ({
  windows: [] as any[],
  vkSession: {
    cookies: {
      get: vi.fn(async () => []),
      set: vi.fn(async () => undefined),
      flushStore: vi.fn(async () => undefined),
    },
    clearStorageData: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
  },
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWebContents extends EventEmitter {
    constructor(private readonly owner: any) { super(); }
    isDestroyed() { return this.owner.destroyed; }
    setAudioMuted() {}
    setWindowOpenHandler() {}
  }

  class FakeBrowserWindow extends EventEmitter {
    destroyed = false;
    private readonly contents = new FakeWebContents(this);

    constructor() {
      super();
      electronMock.windows.push(this);
    }

    get webContents() {
      if (this.destroyed) throw new TypeError('Object has been destroyed');
      return this.contents;
    }

    isDestroyed() { return this.destroyed; }
    loadURL() { return new Promise(() => undefined); }
    close() { this.destroy(); }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  return {
    session: { fromPartition: () => electronMock.vkSession },
    BrowserWindow: FakeBrowserWindow,
  };
});

import { VkAuthService } from '../src/main/vk/auth';

describe('VK login window closing', () => {
  it('rejects cleanly when the user closes the browser before authentication finishes', async () => {
    electronMock.windows.length = 0;
    const auth = new VkAuthService();
    const pending = auth.authenticate('https://vk.ru/id123');

    await vi.waitFor(() => expect(electronMock.windows).toHaveLength(1));
    const window = electronMock.windows[0];

    expect(() => window.destroy()).not.toThrow();
    await expect(pending).rejects.toThrow('Окно входа закрыто');
    expect((auth as any).loginInProgress).toBe(false);
    expect((auth as any).loginWindow).toBeNull();
  });
});
