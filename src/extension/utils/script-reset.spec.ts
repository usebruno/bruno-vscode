import { afterEach, expect, it, vi } from 'vitest';
import type { ExtensionContext, Webview } from 'vscode';
import { ScriptRuntime, TestRuntime } from '@usebruno/js';
import { clearHandlers, setMessageSender } from '../ipc/handlers';
import { getRuntimeVariables, setRuntimeVariables, clearRuntimeVariables } from '../store/runtime-variables';
import { setExtensionContext } from '../store/oauth2';
import { oauth2Store } from './oauth2';
import { stateManager } from '../webview/state-manager';
import { runPreRequestScript, runPostResponseScript, runTests } from './script-runner';

vi.mock('../store/logs', () => ({ default: {}, LogLevel: {} }));
vi.mock('@usebruno/js', () => ({
  TestRuntime: class { async runTests() { return { results: [] as unknown[] }; } },
  ScriptRuntime: class {
    async runRequestScript() {
      return { oauth2CredentialsToReset: ['client'], skipRequest: true };
    }
    async runResponseScript() {
      return { oauth2CredentialsToReset: ['client'], stopExecution: true, nextRequestName: 'other' };
    }
  },
  formatErrorWithContextV2: vi.fn()
}));

const context = {
  collectionUid: 'collection', collectionPath: '/', itemUid: 'item', requestUid: 'request',
  envVars: {}, runtimeVariables: {}, processEnvVars: {}
};
const makeRequest = () => ({ script: { req: 'test', res: 'test' }, oauth2Credentials: { credentialsId: 'client' } });

afterEach(() => {
  clearHandlers();
  clearRuntimeVariables(context.collectionUid);
  setExtensionContext(null);
  vi.restoreAllMocks();
});

it('clears only removed URLs when a new grant arrives during a script reset', async () => {
  const view = {} as Webview;
  vi.spyOn(stateManager, 'collectionWebviews').mockReturnValue([view]);
  const send = vi.spyOn(stateManager, 'sendTo').mockImplementation(() => undefined);
  const entry = (url: string, data: string) => ({ url, data, credentialsId: 'client' });
  let credentials = [entry('a', 'old'), entry('b', 'old')];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const update = vi.fn(async () => {
    credentials = [];
    await pending;
  });
  setExtensionContext({ globalState: {
    get: () => [{ collectionUid: context.collectionUid, credentials }], update
  } } as unknown as ExtensionContext);
  const replacement = { access_token: 'replacement' };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(({ url }) => url === 'a' ? replacement : null);
  const request = makeRequest();
  const result = runPreRequestScript(request, context);
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  credentials.push(entry('a', 'replacement'));
  release();
  await expect(result).resolves.toMatchObject({ success: true, skipRequest: true });
  expect(request.oauth2Credentials).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith(view, 'main:credentials-clear', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: 'b'
  });
  expect(send).toHaveBeenCalledWith(view, 'main:credentials-update', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: 'a',
    credentials: replacement, credentialsRetained: false
  });
});

it('retains script decisions alongside the persistence error', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  setExtensionContext({ globalState: {
    get: (): unknown[] => [], update: async () => { throw new Error('write failed'); }
  } } as unknown as ExtensionContext);
  const failed = { success: false, error: 'Unable to clear OAuth2 credentials' };
  await expect(runPreRequestScript(makeRequest(), context)).resolves.toMatchObject({ ...failed, skipRequest: true });
  await expect(runPostResponseScript(makeRequest(), {}, context)).resolves.toMatchObject({
    ...failed, stopExecution: true, nextRequestName: 'other'
  });
});

it.each([false, true])('discards late script effects after cancellation (partial error=%s)', async (failed) => {
  const stopped = new AbortController();
  const send = vi.fn();
  const update = vi.fn();
  setExtensionContext({ globalState: { get: (): unknown[] => [], update } } as unknown as ExtensionContext);
  setMessageSender(send);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const old = {
    runtimeVariables: { value: 'old' }, envVariables: { value: 'old' },
    results: [{ uid: 'old' }], oauth2CredentialsToReset: ['client']
  };
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockImplementationOnce(async () => {
    await pending;
    if (failed) throw Object.assign(new Error('late error'), { partialResults: old });
    return old as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>;
  });
  const result = runPreRequestScript(makeRequest(), { ...context, signal: stopped.signal });
  stopped.abort();
  setRuntimeVariables(context.collectionUid, { value: 'retry' });
  release();
  await result;
  expect(getRuntimeVariables(context.collectionUid)).toEqual({ value: 'retry' });
  expect(send).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('reconciles an in-flight clear without resetting the next grant or publishing late tests', async () => {
  const stopped = new AbortController();
  const send = vi.fn();
  setMessageSender(send);
  const view = {} as Webview;
  vi.spyOn(stateManager, 'collectionWebviews').mockReturnValue([view]);
  const notify = vi.spyOn(stateManager, 'sendTo').mockImplementation(() => undefined);
  const update = vi.fn(async () => { stopped.abort(); });
  setExtensionContext({ globalState: { get: (): unknown[] => [], update } } as unknown as ExtensionContext);
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockResolvedValueOnce({
    results: [{ uid: 'old' }], oauth2CredentialsToReset: ['client', 'other']
  } as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>);
  await runPreRequestScript(makeRequest(), { ...context, signal: stopped.signal });
  expect(update).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledExactlyOnceWith(view, 'main:credentials-clear', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: undefined
  });
  expect(send.mock.calls.some(([channel]) => channel === 'main:pre-request-test-results')).toBe(false);
});

it.each([true, false])('suppresses late test results on cancellation (throws=%s)', async (failed) => {
  const stopped = new AbortController();
  const send = vi.fn();
  setMessageSender(send);
  vi.spyOn(TestRuntime.prototype, 'runTests').mockImplementationOnce(async () => {
    stopped.abort();
    const late = { runtimeVariables: { value: 'old' }, results: [{ uid: 'late' }] };
    if (failed) throw Object.assign(new Error('late'), { partialResults: late });
    return late as unknown as Awaited<ReturnType<TestRuntime['runTests']>>;
  });
  await runTests({ tests: 'test' }, {}, { ...context, signal: stopped.signal });
  expect(send).not.toHaveBeenCalled();
  expect(getRuntimeVariables(context.collectionUid)).toEqual({});
});
