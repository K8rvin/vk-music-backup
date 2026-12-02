import { describe, expect, it, vi } from 'vitest';
import { OperationControl } from '../src/main/operation-control';
import { OperationCancelledError } from '../src/main/errors';

describe('OperationControl', () => {
  it('waits during pause and resumes', async () => {
    vi.useFakeTimers();
    const control = new OperationControl();
    control.pause();
    let resumed = false;
    const checkpoint = control.checkpoint().then(() => { resumed = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(resumed).toBe(false);
    control.resume();
    await checkpoint;
    expect(resumed).toBe(true);
    vi.useRealTimers();
  });

  it('cancels a pending delay', async () => {
    const control = new OperationControl();
    const delay = control.delay(60_000);
    control.cancel();
    await expect(delay).rejects.toBeInstanceOf(OperationCancelledError);
  });
});
