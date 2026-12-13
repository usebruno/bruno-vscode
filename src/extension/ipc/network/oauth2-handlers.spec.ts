import { afterEach, expect, it, vi } from 'vitest';
import axios from 'axios';
import type { ExtensionContext, Webview } from 'vscode';
import path from 'node:path';
import { setExtensionContext } from '../../store/oauth2';
import { stateManager } from '../../webview/state-manager';
import { OAuth2AuthorizationError, oauth2Store, persistOauth2Credentials, clearOauth2Credentials } from '../../utils/oauth2';
import { publishOAuth2Update, registerOAuth2Handlers, applyOAuth2ToRequest } from './oauth2-handlers';
import { clearCurrentWebview, clearHandlers, handleInvoke, setCurrentWebview, setMessageSender } from '../handlers';

vi.mock('../../utils/script-runner', () => ({
  runPreRequestScript: async () => ({ success: true }),
  runOnFailHandler: vi.fn(),
  runPostResponseVars: vi.fn(),
  runPostResponseScript: async () => ({ success: true }),
  runAssertions: () => ({ results: [] as unknown[] }),
  runTests: async () => ({ success: true, results: [] as unknown[] })
}));

const key = { collectionUid: 'collection', url: 'https://token.test', credentialsId: 'client' };
const debugInfo = { data: [{ request: 'private' }] };
const open = (collectionUid?: string) => {
  const postMessage = vi.fn();
  const view = { postMessage } as unknown as Webview;
  stateManager.addWebview(view);
  stateManager.sendTo(view, 'main:set-view', { collectionUid });
  postMessage.mockClear();

  return { view, postMessage };
};

afterEach(() => {
  setExtensionContext(null);
  clearCurrentWebview();
  clearHandlers();
  stateManager.dispose();
  vi.restoreAllMocks();
});

it.each([true, false])('publishes the latest stored token only to its collection (late success=%s)', (success) => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const other = open('other');
  const unassigned = open();
  const removed = open(key.collectionUid);
  stateManager.removeWebview(removed.view);
  const current = { access_token: 'new' };
  const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(current);
  publishOAuth2Update(origin.view, {
    ...key, debugInfo, ...(success ? { credentials: { access_token: 'old' } }
      : { credentials: null, credentialsRetained: false, error: 'invalid_grant' })
  });
  expect(read).toHaveBeenCalledWith(key);
  const state = { ...key, itemUid: undefined, folderUid: null, credentials: current, credentialsRetained: false };
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'event', channel: 'main:credentials-update', args: [state] });
  expect(origin.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: 'event', channel: 'main:credentials-update', args: [{ ...state, debugInfo, error: success ? undefined : 'invalid_grant' }]
  });
  expect(other.postMessage).not.toHaveBeenCalled();
  expect(unassigned.postMessage).not.toHaveBeenCalled();
  expect(removed.postMessage).not.toHaveBeenCalled();
});

it('publishes implicit-grant credentials even without exchange diagnostics', () => {
  const origin = open(key.collectionUid);
  const credentials = { access_token: 'implicit' };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(credentials);
  publishOAuth2Update(origin.view, { ...key, credentials });
  expect(origin.postMessage.mock.calls[0][0].args[0]).toMatchObject({ credentials, credentialsRetained: false });
});

it('keeps diagnostics private and clears only on explicit invalidation', () => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  publishOAuth2Update(origin.view, { ...key, error: 'timeout', credentialsRetained: true });
  expect(read).not.toHaveBeenCalled();
  expect(origin.postMessage.mock.calls[0][0].args[0]).toMatchObject({ error: 'timeout', credentialsRetained: true });
  expect(peer.postMessage).not.toHaveBeenCalled();
  publishOAuth2Update(origin.view, { ...key, credentials: { access_token: 'late' }, debugInfo });
  expect(peer.postMessage).not.toHaveBeenCalled();
  publishOAuth2Update(null, { ...key, credentials: null, credentialsRetained: false, error: 'invalid_grant' });
  expect(peer.postMessage.mock.calls[0][0].args[0]).toEqual({
    ...key, itemUid: undefined, folderUid: null, credentialsRetained: false, credentials: null
  });
});

it('cancels OAuth preparation during a shared credential write without cancelling the write', async () => {
  const tokenKey = { ...key, collectionUid: 'cancel-oauth-wait' };
  let cache: unknown = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
  update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
  setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
  const controller = new AbortController();
  const settings = vi.fn();
  try {
    const saving = persistOauth2Credentials({ ...tokenKey, credentials: { access_token: 'pending' } });
    const request = { oauth2: { grantType: 'client_credentials', accessTokenUrl: tokenKey.url, credentialsId: tokenKey.credentialsId, clientId: 'id', autoFetchToken: true } };
    const preparation = applyOAuth2ToRequest(request, tokenKey.collectionUid, undefined, settings, controller.signal);
    const assertion = expect(preparation).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    controller.abort();
    await assertion;
    expect(settings).not.toHaveBeenCalled();
    release();
    expect(await saving).toBe(true);
  } finally {
    release();
    await clearOauth2Credentials(tokenKey);
  }
});

it.each(['success', 'invalid_grant', 'clear'] as const)('stops the caller but reconciles an issued refresh outcome (%s)', async (mode) => {
  const tokenKey = { ...key, collectionUid: 'cancel-rotation-' + mode };
  const peer = open(tokenKey.collectionUid);
  let cache: unknown = [];
  setExtensionContext({ globalState: { get: () => cache, update: async (_name: string, value: unknown) => { cache = value; } } } as unknown as ExtensionContext);
  const controller = new AbortController();
  const originalAdapter = axios.defaults.adapter;
  let dispatched!: () => void;
  let respond!: () => void;
  const ready = new Promise<void>((resolve) => { dispatched = resolve; });
  const response = new Promise<void>((resolve) => { respond = resolve; });
  const adapter = vi.fn(async (config: any) => {
    dispatched();
    await response;
    return { status: 200, statusText: 'OK', headers: {}, config,
      data: Buffer.from(JSON.stringify(mode === 'invalid_grant' ? { error: 'invalid_grant' } : { access_token: 'rotated', refresh_token: 'new-refresh' })) };
  });
  axios.defaults.adapter = adapter;
  try {
    expect(await persistOauth2Credentials({ ...tokenKey, credentials: { access_token: 'old', refresh_token: 'old-refresh', expires_in: -1 } })).toBe(true);
    const request = { oauth2: { grantType: 'client_credentials', accessTokenUrl: tokenKey.url, credentialsId: tokenKey.credentialsId,
      clientId: 'id', autoRefreshToken: true, autoFetchToken: true } };
    const preparation = applyOAuth2ToRequest(request, tokenKey.collectionUid, undefined, undefined, controller.signal);
    const assertion = expect(preparation).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await ready;
    controller.abort();
    await assertion;
    expect(adapter.mock.calls[0][0].signal.aborted).toBe(false);
    if (mode === 'clear') {
      expect(await clearOauth2Credentials(tokenKey)).toBe(true);
    }
    respond();
    if (mode !== 'clear') {
      await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalled());
      expect(peer.postMessage.mock.calls.at(-1)?.[0].args[0]).toMatchObject({
        credentials: mode === 'success' ? { access_token: 'rotated', refresh_token: 'new-refresh' } : null
      });
    } else {
      await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1));
    }
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveProperty('headers');
  } finally {
    respond();
    axios.defaults.adapter = originalAdapter;
    await clearOauth2Credentials(tokenKey);
  }
});

it('ends the publication wait on Stop without cancelling reconciliation', async () => {
  const tokenKey = { ...key, collectionUid: 'cancel-publication' };
  const origin = open(tokenKey.collectionUid);
  let cache: unknown = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setExtensionContext({ globalState: { get: () => cache, update: async (_name: string, value: unknown) => { cache = value; await gate; } } } as unknown as ExtensionContext);
  const controller = new AbortController();
  try {
    const saving = persistOauth2Credentials({ ...tokenKey, credentials: { access_token: 'replacement' } });
    const publication = publishOAuth2Update(origin.view, { ...tokenKey, credentials: { access_token: 'old' }, debugInfo }, controller.signal);
    controller.abort();
    await publication;
    expect(origin.postMessage).not.toHaveBeenCalled();
    release();
    expect(await saving).toBe(true);
    await vi.waitFor(() => expect(origin.postMessage).toHaveBeenCalled());
    const state = origin.postMessage.mock.calls.at(-1)?.[0].args[0];
    expect(state).toMatchObject({ credentials: { access_token: 'replacement' } });
    expect(state).not.toHaveProperty('debugInfo');
  } finally {
    release();
    await clearOauth2Credentials(tokenKey);
  }
});

it('reconciles a late invalidation only after a newer write settles', async () => {
  const tokenKey = { ...key, collectionUid: 'publish-pending-token' };
  const origin = open(tokenKey.collectionUid);
  const peer = open(tokenKey.collectionUid);
  let cache: unknown = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
  update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
  setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
  try {
    const saving = persistOauth2Credentials({ ...tokenKey, credentials: { access_token: 'replacement' } });
    const publication = publishOAuth2Update(origin.view, { ...tokenKey, credentials: null, credentialsRetained: false, error: 'invalid_grant' });
    expect(origin.postMessage).not.toHaveBeenCalled();
    expect(peer.postMessage).not.toHaveBeenCalled();
    release();
    expect(await saving).toBe(true);
    await publication;
    expect(peer.postMessage.mock.calls[0][0].args[0]).toMatchObject({ credentials: { access_token: 'replacement' } });
    expect(origin.postMessage.mock.calls[0][0].args[0]).toMatchObject({ credentials: { access_token: 'replacement' }, error: 'invalid_grant' });
  } finally {
    release();
    await clearOauth2Credentials(tokenKey);
  }
});

it.each([false, true])('waits for manual cache persistence before notifying editors (failed=%s)', async (failed) => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const other = open('other');
  const retained = { credentialsId: key.credentialsId, url: 'https://different.test', data: 'other' };
  const current = { collectionUid: key.collectionUid, credentials: [retained, {
    credentialsId: key.credentialsId, url: key.url, data: 'old'
  }] };
  let save!: () => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((resolve, fail) => {
    save = resolve;
    reject = fail;
  });
  let cache: unknown = [current];
  const update = vi.fn(async (_name: string, value: unknown) => {
    cache = value;
    await pending;
  });
  // A second update compensates a failed staged write.
  update.mockImplementationOnce(async (_name, value) => { cache = value; await pending; });
  update.mockImplementation(async (_name, value) => { cache = value; });
  setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  registerOAuth2Handlers();
  const result = handleInvoke('clear-oauth2-cache', [key.collectionUid, key.url, key.credentialsId]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(update).toHaveBeenCalledExactlyOnceWith('oauth2.collections', [{ collectionUid: key.collectionUid, credentials: [retained] }]);
  expect(origin.postMessage).not.toHaveBeenCalled();
  expect(peer.postMessage).not.toHaveBeenCalled();
  if (failed) {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    reject(new Error('storage unavailable'));
    await expect(result).rejects.toThrow('Unable to clear OAuth2 credentials');
    expect(origin.postMessage).not.toHaveBeenCalled();
    expect(peer.postMessage).not.toHaveBeenCalled();
  } else {
    save();
    await expect(result).resolves.toBeUndefined();
    const event = { type: 'event', channel: 'main:credentials-update', args: [{
      ...key, itemUid: undefined, folderUid: null, credentialsRetained: false, credentials: null
    }] };
    expect(origin.postMessage).toHaveBeenCalledExactlyOnceWith(event);
    expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith(event);
  }
  expect(other.postMessage).not.toHaveBeenCalled();
});

it('keeps failed folder-run refresh and browser diagnostics on the initiating view', async () => {
  const { default: registerNetworkIpc } = await import('./index');
  const oauth = await import('./oauth2-handlers');
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const diagnostics = { data: [
    { response: { status: 400, data: { error: 'invalid_grant' } } },
    { response: { status: '-', statusText: 'Authorization was cancelled by user' } }
  ] };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  vi.spyOn(oauth, 'applyOAuth2ToRequest').mockRejectedValue(new OAuth2AuthorizationError({
    ...key, credentials: null, credentialsRetained: false, error: 'Authorization was cancelled by user', debugInfo: diagnostics
  }));
  const item = { uid: 'run-item', type: 'http-request', name: 'Test', request: {
    url: 'https://api.test', method: 'GET', auth: { mode: 'oauth2', oauth2: { grantType: 'authorization_code' } }
  } };
  const folder = { uid: 'folder', items: [item] };
  registerNetworkIpc();
  setCurrentWebview(origin.view);
  await handleInvoke('renderer:run-collection-folder', [folder, { uid: key.collectionUid, pathname: '/collection', items: [folder] }, null, false]);
  setCurrentWebview(peer.view);
  await vi.waitFor(() => expect(origin.postMessage).toHaveBeenCalledWith({
    type: 'event', channel: 'main:credentials-update', args: [expect.objectContaining({
      ...key, itemUid: item.uid, debugInfo: diagnostics, error: 'Authorization was cancelled by user'
    })]
  }));
  const updates = peer.postMessage.mock.calls.map(([message]) => message).filter((message) => message.channel === 'main:credentials-update');
  expect(updates).toHaveLength(1);
  const [payload] = updates[0].args;
  expect(payload).toMatchObject({ ...key, itemUid: item.uid, credentials: null, credentialsRetained: false });
  expect(payload).not.toHaveProperty('error');
  expect(payload).not.toHaveProperty('debugInfo');
});

it('does not publish a rejected clear when its previous snapshot is restored', async () => {
  const peer = open(key.collectionUid);
  const other = open('other');
  let cache: unknown = [{ collectionUid: key.collectionUid, credentials: [key] }];
  setExtensionContext({ globalState: {
    get: () => cache,
    update: async (_key: string, value: unknown) => {
      cache = value;
      throw new Error('write failed');
    }
  } } as unknown as ExtensionContext);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  registerOAuth2Handlers();
  await expect(handleInvoke('clear-oauth2-cache', [key.collectionUid, key.url, key.credentialsId]))
    .rejects.toThrow('Unable to clear OAuth2 credentials');
  expect(peer.postMessage).not.toHaveBeenCalled();
  expect(other.postMessage).not.toHaveBeenCalled();
});

const requestItem = (uid: string) => ({
  uid, type: 'http-request', name: uid, pathname: path.join('/collection', uid + '.bru'),
  request: { url: 'http://127.0.0.1:1', method: 'GET', auth: { mode: 'oauth2', oauth2: { grantType: 'authorization_code' } } }
});

it.each(['script', 'test'] as const)('preserves a completed HTTP response when Stop interrupts the %s phase', async (phase) => {
  const { default: registerNetworkIpc } = await import('./index');
  const scripts = await import('../../utils/script-runner');
  const network = await import('./axios-instance');
  const { Readable } = await import('node:stream');
  const send = vi.fn();
  setMessageSender(send);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const post = vi.spyOn(scripts, 'runPostResponseScript').mockImplementation(async () => {
    if (phase === 'script') {
      await pending;
    }
    return { success: true };
  });
  const tests = vi.spyOn(scripts, 'runTests').mockImplementation(async () => {
    if (phase === 'test') {
      await pending;
    }
    return { success: true, results: [] };
  });
  vi.spyOn(network, 'createAxiosInstance').mockReturnValue({
    request: async (config: any) => ({
      status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' },
      config, data: Readable.from([Buffer.from('completed')])
    }),
    dispose: vi.fn()
  } as unknown as ReturnType<typeof network.createAxiosInstance>);
  try {
    registerNetworkIpc();
    const item = { ...requestItem('completed'), request: { url: 'http://127.0.0.1:1', method: 'GET' } };
    const result = handleInvoke('send-http-request', [item, { uid: key.collectionUid, pathname: '/collection', items: [item] }, null]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('main:run-request-event', expect.objectContaining({
      type: 'response-received', response: expect.objectContaining({ status: 200, data: 'completed' })
    })));
    await vi.waitFor(() => expect(phase === 'script' ? post : tests).toHaveBeenCalled());
    const queued = send.mock.calls.find(([, event]) => event.type === 'request-queued')![1];
    await handleInvoke('cancel-http-request', [queued.cancelTokenUid]);
    await expect(result).resolves.toMatchObject({ status: 200, data: 'completed' });
    if (phase === 'script') {
      expect(tests).not.toHaveBeenCalled();
    }
  } finally {
    release();
  }
});

it('cancels a queued request without waiting for script persistence or sending after it settles', async () => {
  const { default: registerNetworkIpc } = await import('./index');
  const scripts = await import('../../utils/script-runner');
  const oauth = await import('./oauth2-handlers');
  const authorize = vi.spyOn(oauth, 'applyOAuth2ToRequest').mockRejectedValue(new Error('unexpected transport'));
  const send = vi.fn();
  setMessageSender(send);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const pre = vi.spyOn(scripts, 'runPreRequestScript').mockImplementationOnce(async () => {
    await pending;
    return { success: true };
  });
  registerNetworkIpc();
  const item = requestItem('outer');
  const result = handleInvoke('send-http-request', [item, { uid: key.collectionUid, pathname: '/collection', items: [item] }, null]);
  await vi.waitFor(() => expect(pre).toHaveBeenCalled());
  const queued = send.mock.calls.find(([, event]) => event.type === 'request-queued')![1];
  await handleInvoke('cancel-http-request', [queued.cancelTokenUid]);
  await expect(result).resolves.toMatchObject({ error: 'Request cancelled' });
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(send.mock.calls.some(([, event]) => event.type === 'request-sent')).toBe(false);
  expect(authorize).not.toHaveBeenCalled();
});

it.each([false, true])('rejects nested requests before transport when a reset fails (folder=%s)', async (folderRun) => {
  const { default: registerNetworkIpc } = await import('./index');
  const scripts = await import('../../utils/script-runner');
  const oauth = await import('./oauth2-handlers');
  const authorize = vi.spyOn(oauth, 'applyOAuth2ToRequest').mockRejectedValue(new Error('unexpected transport'));
  const outer = requestItem('outer');
  const inner = requestItem('inner');
  const folder = { uid: 'folder', items: [outer] };
  const collection = { uid: key.collectionUid, pathname: '/collection', items: [folderRun ? folder : outer, inner] };
  const nested = vi.fn();
  vi.spyOn(scripts, 'runPreRequestScript').mockImplementationOnce(async (_request, context) => {
    try {
      await context.runRequestByItemPathname!('inner.bru');
    } catch (error) {
      nested((error as Error).message);
    }
    return { success: true, skipRequest: true };
  }).mockResolvedValueOnce({ success: false, error: 'Unable to clear OAuth2 credentials', skipRequest: true });
  registerNetworkIpc();
  if (folderRun) {
    await handleInvoke('renderer:run-collection-folder', [folder, collection, null, false]);
  } else {
    await handleInvoke('send-http-request', [outer, collection, null]);
  }
  await vi.waitFor(() => expect(nested).toHaveBeenCalledWith('Unable to clear OAuth2 credentials'));
  expect(authorize).not.toHaveBeenCalled();
});

it('stops a folder during its pre-request script without marking the item as a script failure', async () => {
  const { default: registerNetworkIpc } = await import('./index');
  const scripts = await import('../../utils/script-runner');
  const variables = await import('../../store/runtime-variables');
  const send = vi.fn();
  setMessageSender(send);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const pre = vi.spyOn(scripts, 'runPreRequestScript').mockImplementationOnce(async () => {
    await pending;
    return { success: false, error: 'stale' };
  });
  registerNetworkIpc();
  const folder = { uid: 'folder', items: [requestItem('outer')] };
  const collection = { uid: key.collectionUid, pathname: '/collection', items: [folder] };
  const { cancelTokenUid } = await handleInvoke('renderer:run-collection-folder', [folder, collection, null, false]) as { cancelTokenUid: string };
  await vi.waitFor(() => expect(pre).toHaveBeenCalled());
  try {
    variables.setRuntimeVariables(key.collectionUid, { newer: true });
    await handleInvoke('renderer:cancel-request', [cancelTokenUid]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('main:run-folder-event', expect.objectContaining({
      type: 'testrun-ended', cancelled: true, cancelTokenUid, statusText: 'Runner execution cancelled', error: null
    })));
    expect(pre.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(variables.getRuntimeVariables(key.collectionUid)).toEqual({ newer: true });
  } finally {
    release();
    variables.clearRuntimeVariables(key.collectionUid);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(send.mock.calls.map(([, event]) => event.type)).toEqual(['testrun-started', 'request-queued', 'testrun-ended']);
});

it('finishes a cancelled delay in the initiating editor after focus changes', async () => {
  const { default: registerNetworkIpc } = await import('./index');
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  registerNetworkIpc();
  setCurrentWebview(origin.view);
  const folder = { uid: 'folder', items: [requestItem('outer')] };
  const collection = { uid: key.collectionUid, pathname: '/collection', items: [folder] };
  const { cancelTokenUid } = await handleInvoke('renderer:run-collection-folder', [folder, collection, null, false, 60000]) as { cancelTokenUid: string };
  setCurrentWebview(peer.view);
  const events = () => origin.postMessage.mock.calls.map(([message]) => message.args[0]);
  try {
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ type: 'request-sent', cancelTokenUid })));
  } finally {
    await handleInvoke('renderer:cancel-request', [cancelTokenUid]);
  }
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({
    type: 'testrun-ended', cancelled: true, cancelTokenUid, error: null
  })));
  expect(events().some((event) => event.type === 'error')).toBe(false);
  expect(peer.postMessage).not.toHaveBeenCalled();
});

it.each(['runPostResponseScript', 'runTests'] as const)('ends a folder immediately during %s on its last item', async (phase) => {
  const { default: registerNetworkIpc } = await import('./index');
  const { Readable } = await import('node:stream');
  const axios = await import('./axios-instance');
  vi.spyOn(axios, 'createAxiosInstance').mockReturnValue({
    request: async () => ({ status: 200, statusText: 'OK', headers: {}, data: Readable.from([Buffer.from('ok')]) }),
    dispose: vi.fn()
  } as unknown as ReturnType<typeof axios.createAxiosInstance>);
  const scripts = await import('../../utils/script-runner');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const active = vi.spyOn(scripts, phase).mockImplementationOnce(async () => {
    await pending;
    throw new Error('late failure');
  });
  const send = vi.fn();
  setMessageSender(send);
  registerNetworkIpc();
  const item = { ...requestItem('last'), request: { url: 'http://127.0.0.1:1', method: 'GET' } };
  const folder = { uid: 'folder', items: [item] };
  const collection = { uid: key.collectionUid, pathname: '/collection', items: [folder] };
  const { cancelTokenUid } = await handleInvoke('renderer:run-collection-folder', [folder, collection, null, false]) as { cancelTokenUid: string };
  const events = () => send.mock.calls.map(([, event]) => event);
  try {
    await vi.waitFor(() => expect(active).toHaveBeenCalled());
    await handleInvoke('renderer:cancel-request', [cancelTokenUid]);
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({
      type: 'testrun-ended', cancelled: true, cancelTokenUid, error: null
    })));
  } finally {
    release();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(events().filter((event) => event.type === 'testrun-ended')).toHaveLength(1);
  expect(events().some((event) => event.type === 'test-results' || event.type === 'error')).toBe(false);
  expect(events().at(-1).type).toBe('testrun-ended');
});

it.each([[false, 200], [false, 413], [true, 200], [true, 413]] as const)('retains a completed HTTP response when cancellation stops the upload (folder=%s, status=%s)', async (folderRun, status) => {
  const { default: registerNetworkIpc } = await import('./index');
  const lifecycle = await import('./request-lifecycle');
  const axios = await import('./axios-instance');
  const { Readable } = await import('node:stream');
  const { AxiosError } = await import('axios');
  const { ClientRequest } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const scripts = await import('../../utils/script-runner');
  const vars = vi.spyOn(scripts, 'runPostResponseVars').mockClear();
  const post = vi.spyOn(scripts, 'runPostResponseScript');
  const tests = vi.spyOn(scripts, 'runTests');
  const send = vi.fn();
  setMessageSender(send);
  const outgoing = Object.setPrototypeOf(new EventEmitter(), ClientRequest.prototype) as InstanceType<typeof ClientRequest>;
  Object.defineProperties(outgoing, {
    writableFinished: { value: false }, destroyed: { value: false, writable: true }, closed: { value: false, writable: true }
  });
  const destroy = vi.fn(() => {
    outgoing.destroyed = true;
    outgoing.emit('close');
    return outgoing;
  });
  Object.defineProperty(outgoing, 'destroy', { value: destroy });
  const body = status === 413 ? 'too large' : 'ok';
  vi.spyOn(axios, 'createAxiosInstance').mockReturnValue({
    request: async (config: any) => {
      const response = { status, statusText: status === 413 ? 'Payload Too Large' : 'OK', headers: {},
        data: Readable.from([Buffer.from(body)]), request: outgoing, config };
      if (status === 413) throw new AxiosError('Request failed with status code 413', AxiosError.ERR_BAD_REQUEST, config, outgoing, response);
      return response;
    },
    dispose: vi.fn()
  } as unknown as ReturnType<typeof axios.createAxiosInstance>);
  const waitForResponseUpload = lifecycle.waitForResponseUpload;
  vi.spyOn(lifecycle, 'waitForResponseUpload').mockImplementationOnce(async (...args) => {
    const queued = send.mock.calls.find(([, event]) => event.type === 'request-queued')![1];
    await handleInvoke(folderRun ? 'renderer:cancel-request' : 'cancel-http-request', [queued.cancelTokenUid]);
    await waitForResponseUpload(...args);
  });
  registerNetworkIpc();
  const item = { ...requestItem('upload'), request: { url: 'http://127.0.0.1:1', method: 'GET' } };
  const folder = { uid: 'folder', items: [item] };
  const collection = { uid: key.collectionUid, pathname: '/collection', items: [folderRun ? folder : item] };
  if (folderRun) {
    await handleInvoke('renderer:run-collection-folder', [folder, collection, null, false]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('main:run-folder-event', expect.objectContaining({
      type: 'testrun-ended', cancelled: true
    })));
    expect(send).toHaveBeenCalledWith('main:run-folder-event', expect.objectContaining({
      type: 'response-received', responseReceived: expect.objectContaining({ status, data: body })
    }));
  } else {
    await expect(handleInvoke('send-http-request', [item, collection, null])).resolves.toMatchObject({ status, data: body });
  }
  expect(destroy).toHaveBeenCalledOnce();
  expect(vars).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(tests).not.toHaveBeenCalled();
});
