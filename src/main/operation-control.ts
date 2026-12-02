import { OperationCancelledError } from './errors';

export class OperationControl {
  private readonly abortController = new AbortController();
  private paused = false;
  private resumeWaiters: Array<() => void> = [];

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get isCancelled(): boolean {
    return this.abortController.signal.aborted;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.resumeWaiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  cancel(): void {
    this.paused = false;
    this.abortController.abort();
    this.resume();
  }

  async checkpoint(): Promise<void> {
    this.throwIfCancelled();
    if (this.paused) {
      await new Promise<void>((resolve) => this.resumeWaiters.push(resolve));
    }
    this.throwIfCancelled();
  }

  throwIfCancelled(): void {
    if (this.isCancelled) {
      throw new OperationCancelledError();
    }
  }

  async delay(milliseconds: number): Promise<void> {
    await abortableDelay(milliseconds, this.signal);
    await this.checkpoint();
  }
}

export function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new OperationCancelledError());
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new OperationCancelledError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
