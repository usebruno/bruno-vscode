import { describe, expect, it, vi } from 'vitest';
import toast from 'react-hot-toast';
import { clearOauth2Cache, saveCollectionSettings } from './actions';

vi.mock('vscode', () => ({}));

describe('collection settings saves', () => {
  it.each(['yml', 'bru'])('only commits the %s draft after persistence succeeds', async (format) => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const dispatch = vi.fn();
    const brunoConfig = { proxy: { inherit: true } };
    const collection = { uid: 'one', format, pathname: 'root', items: [], brunoConfig: {}, draft: { brunoConfig } };
    vi.stubGlobal('window', { ipcRenderer: { invoke } });
    try {
      const pending = saveCollectionSettings('one', null, true)(dispatch, () => ({ collections: { collections: [collection] } }));
      expect(dispatch).not.toHaveBeenCalled();
      await pending;
      expect(invoke).toHaveBeenCalledTimes(format === 'yml' ? 1 : 2);
      expect(invoke).toHaveBeenNthCalledWith(1, 'renderer:save-collection-root', 'root', expect.anything(), format === 'yml' ? brunoConfig : {});
      if (format === 'bru') {
        expect(invoke).toHaveBeenLastCalledWith('renderer:update-bruno-config', brunoConfig, 'root', expect.anything());
      }
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['invalid host', 'invalid port', 'write failure'])('reports %s once and preserves rejection for callers', async (failure) => {
    const invoke = vi.fn().mockRejectedValue(new Error('read-only'));
    const dispatch = vi.fn();
    const error = vi.spyOn(toast, 'error').mockReturnValue('error');
    const proxy = { inherit: false, disabled: false, config: {
      hostname: failure === 'invalid host' ? 'invalid/host' : 'proxy.test',
      port: failure === 'invalid port' ? 65536 : 3128
    } };
    const collection = { uid: 'one', root: {}, items: [], brunoConfig: {}, draft: { brunoConfig: { proxy } } };
    vi.stubGlobal('window', { ipcRenderer: { invoke } });
    try {
      const pending = saveCollectionSettings('one')(dispatch, () => ({ collections: { collections: [collection] } }));
      // Leave the result unobserved for a full turn, as a click handler does.
      // Vitest reports an unhandled rejection if the thunk fails to observe it.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(error).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledTimes(failure === 'write failure' ? 1 : 0);
      expect(dispatch).not.toHaveBeenCalled();
      const message = failure === 'invalid host' ? 'Specify a valid proxy hostname'
        : failure === 'invalid port' ? 'Specify port between 1 and 65535' : 'read-only';
      await expect(pending).rejects.toThrow(message);
      expect(error.mock.calls[0][0]).toBe(failure === 'write failure' ? 'Failed to save collection settings!' : message);
    } finally {
      vi.unstubAllGlobals();
      error.mockRestore();
    }
  });
});

it.each([false, true])('only removes the grant cleared by the host (replaced=%s)', async (replaced) => {
  const key = { collectionUid: 'one', url: 'https://token.test', credentialsId: 'id' };
  const collection = { uid: 'one', oauth2Credentials: [{ ...key, credentials: { access_token: 'old' } }] };
  const dispatch = vi.fn();
  vi.stubGlobal('window', { ipcRenderer: { invoke: vi.fn().mockResolvedValue(undefined) } });
  try {
    const getState = vi.fn().mockReturnValue({ collections: { collections: [collection] } });
    const pending = clearOauth2Cache(key)(dispatch, getState);
    if (replaced) {
      collection.oauth2Credentials = [{ ...key, credentials: { access_token: 'new' } }];
    }
    await pending;
    expect(dispatch).toHaveBeenCalledTimes(replaced ? 0 : 1);
  } finally {
    vi.unstubAllGlobals();
  }
});
