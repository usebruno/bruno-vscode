import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
// The schema's own rules are not what these tests are about.
vi.mock('@usebruno/schema', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  itemSchema: { validate: () => Promise.resolve(), validateSync: () => true }
}));

const { saveRequest } = await import('./actions');

const invoke = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  invoke.mockClear();
  (globalThis as any).window = { ipcRenderer: { invoke } };
});

const request = {
  method: 'GET',
  url: 'https://example.com',
  params: [],
  headers: [],
  body: { mode: 'none' },
  auth: { mode: 'none' },
  vars: { req: [], res: [] },
  assertions: []
};

const collectionWithDraft = (): any => ({
  uid: 'collection-1',
  pathname: '/collections/one',
  format: 'bru',
  items: [{
    uid: 'item-1',
    type: 'http-request',
    name: 'Request',
    pathname: '/collections/one/Request.bru',
    request,
    draft: { uid: 'item-1', type: 'http-request', name: 'Request', request }
  }]
});

describe('saveRequest', () => {
  test('marks the request saved once the file is written', async () => {
    const state = { collections: { collections: [collectionWithDraft()] } };
    const dispatch = vi.fn();

    await saveRequest('item-1', 'collection-1')(dispatch, () => state as any);

    expect(invoke).toHaveBeenCalledWith('renderer:save-request', '/collections/one/Request.bru', expect.anything(), 'bru');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ payload: { itemUid: 'item-1', collectionUid: 'collection-1' } }));
  });

  test('writes the file but marks nothing saved when the collection closed meanwhile', async () => {
    const state = { collections: { collections: [collectionWithDraft()] } };
    invoke.mockImplementationOnce(async () => {
      state.collections.collections = [];
    });
    const dispatch = vi.fn();

    await saveRequest('item-1', 'collection-1')(dispatch, () => state as any);

    expect(invoke).toHaveBeenCalledWith('renderer:save-request', '/collections/one/Request.bru', expect.anything(), 'bru');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
