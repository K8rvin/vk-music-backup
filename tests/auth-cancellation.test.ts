import { describe, expect, it, vi } from 'vitest';

const electronMock = vi.hoisted(() => ({
  vkSession: {
    cookies: {
      get: vi.fn(),
      flushStore: vi.fn(),
    },
    clearStorageData: vi.fn(),
    clearCache: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  session: { fromPartition: () => electronMock.vkSession },
  BrowserWindow: class {
    constructor() { throw new Error('Login window must not open after cancellation'); }
  },
}));

import { OperationCancelledError } from '../src/main/errors';
import { VkAuthService } from '../src/main/vk/auth';

describe('VK authentication cancellation', () => {
  it('does not continue authentication after a delayed cookie check is cancelled', async () => {
    const resolvers: Array<(value: never[]) => void> = [];
    electronMock.vkSession.cookies.get.mockImplementation(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    const auth = new VkAuthService();
    const pending = auth.authenticate('https://vk.ru/id123');

    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    auth.cancelAuthentication();
    resolvers.forEach((resolve) => resolve([]));

    await expect(pending).rejects.toBeInstanceOf(OperationCancelledError);
  });
});
