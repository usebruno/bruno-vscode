import { configureStore } from '@reduxjs/toolkit';
import { describe, expect, it, vi } from 'vitest';
import collections, { updateCollectionProxy } from '../../slices/collections';
import { saveCollectionSettings } from '../../slices/collections/actions';
import { autosaveMiddleware } from './middleware';

vi.mock('../../slices/collections/actions', () => ({
  saveCollectionSettings: vi.fn()
}));

describe('autosaveMiddleware', () => {
  it('handles a rejected automatic save and keeps the changed proxy draft dirty', async () => {
    const save = vi.fn().mockRejectedValue(new Error('Save failed'));
    vi.mocked(saveCollectionSettings).mockReturnValueOnce(save);
    const store = configureStore({
      reducer: {
        app: () => ({ preferences: { autoSave: { enabled: true, interval: 100 } } }),
        collections
      },
      preloadedState: {
        collections: {
          ...collections(undefined, { type: 'init' }),
          collections: [{ uid: 'collection', root: {}, brunoConfig: {}, items: [] }]
        }
      },
      middleware: (defaults) => defaults().concat(autosaveMiddleware)
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const proxy = { inherit: false, config: { hostname: 'proxy.test', port: 8080 } };
      store.dispatch(updateCollectionProxy({ collectionUid: 'collection', proxy }));
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      // Give Node a real turn to report an unhandled rejection.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(save).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      const collection = store.getState().collections.collections[0];
      expect(collection.draft?.brunoConfig?.proxy).toEqual(proxy);
      expect(collection.brunoConfig).not.toHaveProperty('proxy');
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', unhandled);
    }
  });

  it('cancels a pending automatic save when preferences disable autosave', async () => {
    const save = vi.fn();
    vi.mocked(saveCollectionSettings).mockReturnValueOnce(save);
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { autoSave: { enabled: true, interval: 100 } } }, action: { type: string }) =>
          action.type === 'app/updatePreferences' ? { preferences: { autoSave: { enabled: false, interval: 100 } } } : state,
        collections
      },
      preloadedState: {
        collections: {
          ...collections(undefined, { type: 'init' }),
          collections: [{ uid: 'collection', root: {}, brunoConfig: {}, items: [] }]
        }
      },
      middleware: (defaults) => defaults().concat(autosaveMiddleware)
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const proxy = { inherit: false, config: { hostname: 'proxy.test', port: 8080 } };
      store.dispatch(updateCollectionProxy({ collectionUid: 'collection', proxy }));
      expect(vi.getTimerCount()).toBe(1);
      store.dispatch({ type: 'app/updatePreferences', payload: { autoSave: { enabled: false } } });
      await vi.advanceTimersByTimeAsync(100);
      expect(save).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(store.getState().collections.collections[0].draft?.brunoConfig?.proxy).toEqual(proxy);
    } finally {
      vi.useRealTimers();
    }
  });
});
