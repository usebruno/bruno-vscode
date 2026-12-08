import { describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { createRequestDeadline, waitForProxyResolution } from './request-lifecycle';

describe('waitForProxyResolution', () => {
  it('does not start work for an already-canceled request', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 1);
    await expect(waitForProxyResolution(work, controller.signal)).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    expect(work).not.toHaveBeenCalled();
  });

  it('removes listeners after success and rejection', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(waitForProxyResolution(async () => 1, controller.signal)).resolves.toBe(1);
    await expect(waitForProxyResolution(async () => { throw new Error('discovery failed'); }, controller.signal)).rejects.toThrow('discovery failed');
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[1][1]);
  });

  it('bounds a shared wait without canceling the underlying promise', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: number) => void;
      const work = new Promise<number>((resolve) => { finish = resolve; });
      const short = waitForProxyResolution(() => work, undefined, createRequestDeadline(100, Date.now()));
      const long = waitForProxyResolution(() => work, undefined, createRequestDeadline(500, Date.now()));
      const failure = expect(short).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.all([failure, vi.advanceTimersByTimeAsync(100)]);
      finish(42);
      await expect(long).resolves.toBe(42);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the Axios timeout error policy when proxy resolution expires', async () => {
    vi.useFakeTimers();
    try {
      const deadline = createRequestDeadline(50, Date.now(), {
        timeoutErrorMessage: 'custom timeout', transitional: { clarifyTimeoutError: true }
      });
      const waiting = waitForProxyResolution(() => new Promise<never>(() => undefined), undefined, deadline);
      const failure = expect(waiting).rejects.toMatchObject({ code: AxiosError.ETIMEDOUT, message: 'custom timeout' });
      await Promise.all([failure, vi.advanceTimersByTimeAsync(50)]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles a late rejection after cancellation without an unhandled rejection', async () => {
    const controller = new AbortController();
    let rejectWork!: (error: Error) => void;
    const work = new Promise<never>((_, reject) => { rejectWork = reject; });
    const waiting = waitForProxyResolution(() => work, controller.signal);
    const result = expect(waiting).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    await Promise.all([result, Promise.resolve().then(() => controller.abort())]);
    rejectWork(new Error('late failure'));
    await new Promise((resolve) => setImmediate(resolve));
  });
});
