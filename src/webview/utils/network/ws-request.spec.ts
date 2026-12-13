import { expect, it, vi } from 'vitest';
import { sendWsRequest } from './index';

it.each([true, false])('queues WebSocket messages only after a successful start (success=%s)', async (success) => {
  const invoke = vi.fn().mockResolvedValueOnce({ success: true, isActive: false })
    .mockResolvedValueOnce({ success }).mockResolvedValueOnce({ success: true });
  vi.stubGlobal('window', { ipcRenderer: { invoke } });
  try {
    const pending = sendWsRequest({ uid: 'request' }, {}, null, {});
    if (success) {
      await expect(pending).resolves.toEqual({});
      expect(invoke).toHaveBeenLastCalledWith('renderer:ws:queue-message', expect.anything());
    } else {
      await expect(pending).resolves.toMatchObject({ success: false });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenLastCalledWith('renderer:ws:start-connection', expect.anything());
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves a close between the connection check and queueing, and propagates real queue errors', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ success: true, isActive: true })
    .mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true, isActive: true })
    .mockResolvedValueOnce({ success: false, error: 'Queue failed' });
  vi.stubGlobal('window', { ipcRenderer: { invoke } });
  try {
    const send = () => sendWsRequest({ uid: 'request' }, {}, null, {});
    await expect(send()).resolves.toEqual({ success: false });
    await expect(send()).rejects.toThrow('Queue failed');
    expect(invoke).not.toHaveBeenCalledWith('renderer:ws:start-connection', expect.anything());
  } finally {
    vi.unstubAllGlobals();
  }
});
