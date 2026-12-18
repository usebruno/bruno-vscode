import { describe, test, expect, vi } from 'vitest';

vi.mock('vscode', () => ({}));

const { loadGrpcMethodsFromReflection } = await import('./actions');

const getState = (): any => ({
  collections: {
    collections: [{ uid: 'collection-1', pathname: '/collections/one', items: [], environments: [] }]
  },
  globalEnvironments: { globalEnvironments: [], activeGlobalEnvironmentUid: null }
});

const item: any = {
  uid: 'item-1',
  type: 'grpc-request',
  name: 'Greeter',
  request: { url: 'grpc://localhost:50051', headers: [], body: { mode: 'grpc', grpc: [] }, auth: { mode: 'none' } }
};

describe('loadGrpcMethodsFromReflection', () => {
  test('resolves with the host reply, which carries the methods or the error', async () => {
    const reply = { success: true, methods: [{ path: '/helloworld.Greeter/SayHello' }] };
    const invoke = vi.fn().mockResolvedValue(reply);
    (globalThis as any).window = { ipcRenderer: { invoke } };

    const result = await loadGrpcMethodsFromReflection(item, 'collection-1', 'grpc://localhost:50051')(vi.fn(), getState);

    expect(invoke).toHaveBeenCalledWith('grpc:load-methods-reflection', expect.objectContaining({ request: expect.objectContaining({ uid: 'item-1' }) }));
    expect(result).toEqual(reply);
  });
});
