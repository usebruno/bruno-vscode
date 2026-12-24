import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { abandonRequestedSend, requestSend, runInvoke, triggerRequestedSend } from './host-requested-sends';
import { stateManager } from './state-manager';

vi.mock('./state-manager', () => ({ stateManager: { sendTo: vi.fn() } }));
vi.mock('../store/global-environments', () => ({
  globalEnvironmentsStore: {
    getGlobalEnvironments: () => [{ uid: 'g1', name: 'Shared keys', variables: [] }],
    getActiveGlobalEnvironmentUid: () => 'g1'
  }
}));

const webview = {} as vscode.Webview;
const target = { collectionUid: 'c1', collectionPath: '/apis/payments', itemUid: 'r1' };
const opened = async () => {};

/** A token and the way to cancel it. */
function cancellable(): { token: vscode.CancellationToken; cancel: () => void } {
  let cancel = () => {};
  const token = {
    onCancellationRequested: (listener: () => void) => {
      cancel = listener;

      return { dispose: vi.fn() };
    }
  } as unknown as vscode.CancellationToken;

  return { token, cancel: () => cancel() };
}

const sendOf = (uid: string, run: () => Promise<unknown>) => runInvoke('send-http-request', [{ uid }], run);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(stateManager.sendTo).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a send a caller waits on', () => {
  it('asks the webview once, with the global environments and the environment to use, and resolves with what its send returns', async () => {
    const response = requestSend('r1', 'staging', cancellable().token, opened);

    triggerRequestedSend(webview, target);
    triggerRequestedSend(webview, target);
    const result = await sendOf('r1', async () => ({ status: 200 }));

    // The global environments go first: the request is sent with the active one's variables.
    expect(vi.mocked(stateManager.sendTo).mock.calls).toEqual([
      [
        webview,
        'main:load-global-environments',
        {
          globalEnvironments: [{ uid: 'g1', name: 'Shared keys', variables: [] }],
          activeGlobalEnvironmentUid: 'g1'
        }
      ],
      [webview, 'main:trigger-send', { ...target, environment: 'staging' }]
    ]);
    expect(result).toEqual({ status: 200 });
    await expect(response).resolves.toEqual({ status: 200 });
  });

  it('names no environment for a request that is sent without one', async () => {
    const response = requestSend('r1', undefined, cancellable().token, opened);

    triggerRequestedSend(webview, target);
    await sendOf('r1', async () => ({ status: 200 }));
    await response;

    expect(stateManager.sendTo).toHaveBeenCalledWith(webview, 'main:trigger-send', { ...target, environment: null });
  });

  it('asks nothing of a webview whose request no caller waits on', () => {
    triggerRequestedSend(webview, target);

    expect(stateManager.sendTo).not.toHaveBeenCalled();
  });

  it('rejects with the failure of the send, which the webview gets too', async () => {
    const response = requestSend('r1', undefined, cancellable().token, opened);
    response.catch(() => {});

    await expect(sendOf('r1', async () => {
      throw new Error('ECONNREFUSED');
    })).rejects.toThrow('ECONNREFUSED');
    await expect(response).rejects.toThrow('ECONNREFUSED');
  });

  it('is not settled by another request\'s send or another kind of invoke', async () => {
    const response = requestSend('r1', undefined, cancellable().token, opened);
    let settled = false;
    response.then(() => {
      settled = true;
    });

    await sendOf('r2', async () => ({ status: 500 }));
    await runInvoke('renderer:save-request', [{ uid: 'r1' }], async () => null);
    await Promise.resolve();
    expect(settled).toBe(false);

    await sendOf('r1', async () => ({ status: 200 }));
    await expect(response).resolves.toEqual({ status: 200 });
  });

  it('rejects when its webview closes, is cancelled, or cannot be opened', async () => {
    const closed = requestSend('r1', undefined, cancellable().token, opened);
    abandonRequestedSend('r1');
    await expect(closed).rejects.toThrow('The request was closed before its response arrived');

    const { token, cancel } = cancellable();
    const cancelled = requestSend('r1', undefined, token, opened);
    cancel();
    await expect(cancelled).rejects.toBeInstanceOf(vscode.CancellationError);

    await expect(requestSend('r1', undefined, cancellable().token, async () => {
      throw new Error('cannot open');
    })).rejects.toThrow('cannot open');
  });

  it('gives up on a webview that does not start the send, and not on one that has', async () => {
    const neverSent = requestSend('r1', undefined, cancellable().token, opened);
    neverSent.catch(() => {});
    triggerRequestedSend(webview, target);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(neverSent).rejects.toThrow('Bruno did not send the request: its editor did not load it in time');

    const slow = requestSend('r1', undefined, cancellable().token, opened);
    triggerRequestedSend(webview, target);
    const sending = sendOf('r1', () => new Promise((resolve) => setTimeout(() => resolve({ status: 200 }), 60_000)));
    await vi.advanceTimersByTimeAsync(60_000);
    await sending;
    await expect(slow).resolves.toEqual({ status: 200 });
  });
});
