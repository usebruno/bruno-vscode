import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Disposable } from 'vscode';
import collectionWatcher from './collection-watcher';
import { createRequestChanges } from './request-changes';

it('preserves a pending request refresh when the same collection is opened again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bruno-watcher-'));
  const config = join(directory, 'bruno.json');
  const requestPath = join(directory, 'a.bru');
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const updated = vi.fn();
  const first = createRequestChanges(async (pathname, current) => {
    await held;
    if (current()) {
      updated(pathname);
    }
  }, async () => {}, vi.fn());
  const dispose = vi.spyOn(first, 'dispose');
  const replacement = { dispose: vi.fn() };
  const changedFormat = { dispose: vi.fn() };
  const watcher = collectionWatcher as unknown as {
    createWatchers: (path: string, uid: string, format: 'bru' | 'yml') => Disposable[];
  };
  const create = vi.spyOn(watcher, 'createWatchers')
    .mockReturnValueOnce([first])
    .mockReturnValueOnce([replacement])
    .mockReturnValueOnce([changedFormat]);
  let pending: Promise<void> | undefined;
  try {
    await writeFile(config, '{}');
    collectionWatcher.setupWatchersOnly(directory, 'collection');
    pending = first.change(requestPath);
    collectionWatcher.setupWatchersOnly(directory, 'collection');
    expect(create).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(updated).toHaveBeenCalledExactlyOnceWith(requestPath);

    collectionWatcher.setupWatchersOnly(directory, 'new-collection');
    expect(dispose).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(2);
    expect(collectionWatcher.getCollectionUidForPath(directory)).toBe('new-collection');

    await writeFile(join(directory, 'opencollection.yml'), 'name: collection');
    collectionWatcher.setupWatchersOnly(directory, 'new-collection');
    expect(replacement.dispose).toHaveBeenCalledOnce();
    expect(create).toHaveBeenLastCalledWith(directory, 'new-collection', 'yml');
    collectionWatcher.removeWatcher(directory, 'new-collection');
    expect(changedFormat.dispose).toHaveBeenCalledOnce();
    expect(collectionWatcher.getCollectionUidForPath(directory)).toBeUndefined();
  } finally {
    finish();
    await pending;
    collectionWatcher.dispose();
    create.mockRestore();
    dispose.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});
