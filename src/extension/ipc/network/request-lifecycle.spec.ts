import { describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { waitForProxyResolution } from './request-lifecycle';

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

  it('handles a late rejection after cancellation without an unhandled rejection', async () => {
    const controller = new AbortController();
    let rejectWork!: (error: Error) => void;
    const work = new Promise<never>((_, reject) => { rejectWork = reject; });
    const waiting = waitForProxyResolution(() => work, controller.signal);
    const result = expect(waiting).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    await Promise.resolve();
    controller.abort();
    await result;
    rejectWork(new Error('late failure'));
    await new Promise((resolve) => setImmediate(resolve));
  });
});
