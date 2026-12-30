import { describe, expect, it } from 'vitest';
import { stringifyFolder } from '@usebruno/filestore';
import { defaultFolderRoot, type CollectionFormat } from '../../utils/collection';
import { mergeAuth } from './collection';
import { parseFolder } from './parse';

const FORMATS: CollectionFormat[] = ['bru', 'yml'];

describe.each(FORMATS)('a new folder in a %s collection', (format) => {
  const saveAndReadBack = async () => parseFolder(await stringifyFolder(defaultFolderRoot('Orders'), { format }), { format });

  it('keeps its name and the inherit auth mode in the folder file', async () => {
    const root = await saveAndReadBack();

    expect(root.meta?.name).toBe('Orders');
    expect(root.request?.auth?.mode).toBe('inherit');
  });

  it('lets a request that inherits auth use the auth of the collection', async () => {
    const root = await saveAndReadBack();
    const auth = { mode: 'bearer', bearer: { token: 'secret' } };
    const collection = { root: { request: { auth } } };
    const request = { auth: { mode: 'inherit' } };

    mergeAuth(collection as never, request as never, [{ type: 'folder', uid: 'orders', root }] as never);

    expect(request.auth).toEqual(auth);
  });
});
