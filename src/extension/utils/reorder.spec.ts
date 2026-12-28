import { afterEach, describe, expect, it, vi } from 'vitest';
import { Uri, workspace } from 'vscode';
import type { CollectionFormat } from '../../utils/collection';
import { parseFolder } from './parse';
import { placeInOrder, placeItem } from './reorder';

const item = (name: string) => ({ uri: Uri.file(`/c/${name}`), name });
const names = (items: { name: string }[]) => items.map((i) => i.name);

describe('placeInOrder', () => {
  const items = [item('a'), item('b'), item('c'), item('d')];

  it('moves an item in front of another', () => {
    expect(names(placeInOrder(items, items[3].uri, items[1].uri))).toEqual(['a', 'd', 'b', 'c']);
  });

  it('moves an item down in front of a later one', () => {
    expect(names(placeInOrder(items, items[0].uri, items[2].uri))).toEqual(['b', 'a', 'c', 'd']);
  });

  it('moves an item to the end when nothing is given to go before', () => {
    expect(names(placeInOrder(items, items[1].uri))).toEqual(['a', 'c', 'd', 'b']);
  });

  it('moves an item to the end when the item to go before is not among the items', () => {
    expect(names(placeInOrder(items, items[1].uri, Uri.file('/elsewhere')))).toEqual(['a', 'c', 'd', 'b']);
  });

  it('keeps the order when the moved item is not among the items', () => {
    expect(names(placeInOrder(items, Uri.file('/elsewhere'), items[1].uri))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('leaves an item in front of itself where it is', () => {
    expect(names(placeInOrder(items, items[2].uri, items[2].uri))).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('placeItem', () => {
  const FORMATS: CollectionFormat[] = ['bru', 'yml'];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(FORMATS)('keeps a folder without a folder.%s on the auth of its parent', async (format) => {
    const written = new Map<string, string>();
    vi.spyOn(workspace.fs, 'stat').mockRejectedValue(new Error('not found'));
    Object.assign(workspace, { textDocuments: [] });
    Object.assign(workspace.fs, {
      writeFile: async (uri: { path: string }, content: Uint8Array) => written.set(uri.path, new TextDecoder().decode(content))
    });
    const folders = ['a', 'b'].map((name) => ({ ...item(name), params: ['folder'] }));
    const collection = { format };
    const provider = { readChildren: async () => folders };
    const moved = { type: 'folder', uri: folders[1].uri, label: 'b', collection };

    await placeItem(provider as never, moved as never, { dir: Uri.file('/c'), collection, before: folders[0].uri } as never);

    const folder = parseFolder(written.get(`/c/b/folder.${format}`) ?? '', { format });
    expect(folder.meta).toMatchObject({ name: 'b', seq: 1 });
    expect(folder.request?.auth?.mode).toBe('inherit');
  });
});
