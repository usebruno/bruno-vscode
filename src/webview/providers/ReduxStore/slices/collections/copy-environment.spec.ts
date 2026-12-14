import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({}));

const { copyEnvironment } = await import('./actions');

const invoke = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  invoke.mockClear();
  (globalThis as any).window = { ipcRenderer: { invoke } };
});

const getState = (): any => ({
  collections: {
    collections: [{
      uid: 'collection-1',
      pathname: '/collections/one',
      items: [],
      environments: [{ uid: 'env-1', name: 'Local', variables: [] }]
    }]
  }
});

describe('copyEnvironment', () => {
  test('rejects when the base environment is not in the collection', async () => {
    await expect(copyEnvironment('Copy', 'missing-env', 'collection-1')(vi.fn(), getState))
      .rejects.toThrow('Environment not found');
    expect(invoke).not.toHaveBeenCalled();
  });

  test('creates the copy from the base environment', async () => {
    await copyEnvironment('Copy', 'env-1', 'collection-1')(vi.fn(), getState);

    expect(invoke).toHaveBeenCalledWith('renderer:create-environment', '/collections/one', 'Copy', []);
  });
});
