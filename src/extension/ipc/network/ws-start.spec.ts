import { describe, expect, it, vi } from 'vitest';
import { createRequestDeadline } from './request-lifecycle';
import { startAfterWebSocketClose } from './ws-start';

const fixture = () => {
  let finish!: () => void;
  const closing = new Promise<void>((resolve) => { finish = resolve; });
  const client = {
    connectionStatus: vi.fn(() => 'disconnecting'),
    close: vi.fn(() => closing)
  };
  const dispatch = vi.fn(async (_timeout: number | undefined) => 'connected');
  const complete = () => {
    client.connectionStatus.mockReturnValue('disconnected');
    finish();
  };

  return { client, dispatch, complete };
};

describe('WebSocket startup after a previous close', () => {
  it('charges the close wait against the handshake budget', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { client, dispatch, complete } = fixture();
    try {
      const result = startAfterWebSocketClose(client, 'request', new AbortController().signal,
        createRequestDeadline(100), 100, dispatch);
      expect(client.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(40);
      expect(dispatch).not.toHaveBeenCalled();
      complete();
      await expect(result).resolves.toBe('connected');
      expect(dispatch).toHaveBeenCalledWith(60);
    } finally {
      complete();
      vi.useRealTimers();
    }
  });

  it('rejects at expiry before the previous close settles', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { client, dispatch, complete } = fixture();
    try {
      const result = startAfterWebSocketClose(client, 'request', new AbortController().signal,
        createRequestDeadline(100), 100, dispatch);
      const assertion = expect(result).rejects.toMatchObject({ code: 'ECONNABORTED' });
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(dispatch).not.toHaveBeenCalled();
      complete();
      await Promise.resolve();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      complete();
      vi.useRealTimers();
    }
  });

  it('does not open a replacement after cancellation and does not close a newer socket', async () => {
    const { client, dispatch, complete } = fixture();
    const controller = new AbortController();
    const first = startAfterWebSocketClose(client, 'request', controller.signal, undefined, 0, dispatch);
    const canceled = expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    controller.abort();
    await canceled;
    // A newer start sees a replacement that has already opened. A stale
    // close by request ID would now close that replacement, not the old one.
    const replacement = { open: true };
    client.connectionStatus.mockReturnValue('connected');
    client.close.mockImplementation(() => {
      replacement.open = false;
      return Promise.resolve();
    });
    const second = startAfterWebSocketClose(client, 'request', new AbortController().signal, undefined, 0, dispatch);
    await expect(second).resolves.toBe('connected');
    complete();
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(0);
    expect(client.close).toHaveBeenCalledOnce();
    expect(replacement.open).toBe(true);
  });

  it.each(['connected', 'connecting', 'disconnected'])('does not close a %s connection', async (status) => {
    const { client, dispatch } = fixture();
    client.connectionStatus.mockReturnValue(status);
    await expect(startAfterWebSocketClose(client, 'request', new AbortController().signal, undefined, 0, dispatch))
      .resolves.toBe('connected');
    expect(client.close).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith(0);
  });
});
