import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as vscode from 'vscode';

vi.mock('../utils/encryption', () => ({
  encryptStringSafe: (str: string) => ({ success: true, value: str ? `encrypted:${str}` : '' }),
  decryptStringSafe: (str: string) => (str?.startsWith('encrypted:')
    ? { success: true, value: str.replace('encrypted:', '') }
    : { success: false, value: '' })
}));

import { GlobalEnvironmentsStore, setExtensionContext } from './global-environments';

const createMockContext = () => {
  const store = new Map<string, unknown>();
  return {
    globalState: {
      get<T>(key: string, defaultValue?: T): T {
        return (store.get(key) as T) ?? (defaultValue as T);
      },
      update(key: string, value: unknown) {
        store.set(key, value);
        return Promise.resolve();
      }
    }
  } as any;
};

const uid = (prefix: string) => prefix.padEnd(21, 'a');

describe('GlobalEnvironmentsStore', () => {
  let globalEnvironmentsStore: GlobalEnvironmentsStore;

  beforeEach(() => {
    setExtensionContext(createMockContext());
    globalEnvironmentsStore = new GlobalEnvironmentsStore();
  });

  describe('getGlobalEnvironments', () => {
    const save = (variables: any[]) => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('env'), name: 'Global', variables: [] });
      globalEnvironmentsStore.saveGlobalEnvironment({ environmentUid: uid('env'), variables });
      return globalEnvironmentsStore.getGlobalEnvironments()[0].variables;
    };

    test('coerces typed values on read — global envs never pass through the file layer', () => {
      const variables = save([
        { uid: uid('v1'), name: 'timeout', value: '30', type: 'text', enabled: true, secret: false, dataType: 'number' },
        { uid: uid('v2'), name: 'flag', value: 'true', type: 'text', enabled: true, secret: false, dataType: 'boolean' },
        { uid: uid('v3'), name: 'cfg', value: '{"host":"localhost"}', type: 'text', enabled: true, secret: false, dataType: 'object' },
        { uid: uid('v4'), name: 'token', value: 'abc', type: 'text', enabled: true, secret: false }
      ]);

      const byName = (name: string) => variables.find((v: any) => v.name === name);
      expect(byName('timeout')?.value).toBe(30);
      expect(byName('flag')?.value).toBe(true);
      expect(byName('cfg')?.value).toEqual({ host: 'localhost' });
      expect(byName('token')?.value).toBe('abc');
    });

    test('keeps native values written by a script unchanged', () => {
      const variables = save([
        { uid: uid('v1'), name: 'timeout', value: 30, type: 'text', enabled: true, secret: false, dataType: 'number' }
      ]);

      expect(variables[0].value).toBe(30);
    });

    test('coerces a secret after decrypting it', () => {
      const variables = save([
        { uid: uid('v1'), name: 'port', value: '4000', type: 'text', enabled: true, secret: true, dataType: 'number' }
      ]);

      expect(variables[0].value).toBe(4000);
    });
  });

  describe('saveGlobalEnvironment', () => {
    test('keeps the saved environment where it is in the list', () => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('dev'), name: 'Dev', variables: [] });
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('prod'), name: 'Prod', variables: [] });

      globalEnvironmentsStore.saveGlobalEnvironment({
        environmentUid: uid('dev'),
        variables: [{ uid: uid('v1'), name: 'host', value: 'localhost', type: 'text', enabled: true, secret: false }]
      });

      const environments = globalEnvironmentsStore.getGlobalEnvironments();
      expect(environments.map(({ name }) => name)).toEqual(['Dev', 'Prod']);
      expect(environments[0].variables[0].name).toBe('host');
    });
  });

  describe('renameGlobalEnvironment', () => {
    test('keeps the renamed environment where it is in the list', () => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('dev'), name: 'Dev', variables: [] });
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('prod'), name: 'Prod', variables: [] });

      globalEnvironmentsStore.renameGlobalEnvironment({ environmentUid: uid('dev'), name: 'Local' });

      expect(globalEnvironmentsStore.getGlobalEnvironments().map(({ name }) => name)).toEqual(['Local', 'Prod']);
    });
  });

  describe('onDidChange', () => {
    let changes: number;

    beforeEach(() => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('env'), name: 'Global', variables: [] });
      changes = 0;
      globalEnvironmentsStore.onDidChange(() => changes++);
    });

    test('fires once the write can be read back', () => {
      let namesAtChange: string[] = [];
      globalEnvironmentsStore.onDidChange(() => {
        namesAtChange = globalEnvironmentsStore.getGlobalEnvironments().map((env) => env.name);
      });

      globalEnvironmentsStore.renameGlobalEnvironment({ environmentUid: uid('env'), name: 'Renamed' });

      expect(namesAtChange).toEqual(['Renamed']);
    });

    test('fires when the active environment changes', () => {
      globalEnvironmentsStore.selectGlobalEnvironment({ environmentUid: uid('env') });

      expect(changes).toBe(1);
      expect(globalEnvironmentsStore.getActiveGlobalEnvironmentUid()).toBe(uid('env'));
    });

    test('does not fire when a write is refused', () => {
      expect(() => globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('other'), name: 'Global', variables: [] })).toThrow();
      expect(changes).toBe(0);
    });

    test('does not reach a disposed listener', () => {
      let late = 0;
      const listener = globalEnvironmentsStore.onDidChange(() => late++);
      listener.dispose();

      globalEnvironmentsStore.deleteGlobalEnvironment({ environmentUid: uid('env') });

      expect(late).toBe(0);
      expect(changes).toBe(1);
    });
  });

  describe('watchOtherWindows', () => {
    // A second store on the same globalState stands in for another window on the same profile.
    let otherWindow: GlobalEnvironmentsStore;
    let changes: number;
    let setFocused: (focused: boolean) => void;

    beforeEach(() => {
      otherWindow = new GlobalEnvironmentsStore();

      const onDidChangeWindowState = vi.mocked(vscode.window.onDidChangeWindowState);
      onDidChangeWindowState.mockClear();
      globalEnvironmentsStore.watchOtherWindows();
      const [listener] = onDidChangeWindowState.mock.calls[0];
      setFocused = (focused) => listener({ focused } as vscode.WindowState);

      changes = 0;
      globalEnvironmentsStore.onDidChange(() => changes++);
    });

    test('fires for a write made in another window once this window is focused again', () => {
      otherWindow.addGlobalEnvironment({ uid: uid('env'), name: 'Shared', variables: [] });
      expect(changes).toBe(0);

      setFocused(true);

      expect(changes).toBe(1);
      expect(globalEnvironmentsStore.getGlobalEnvironments().map((env) => env.name)).toEqual(['Shared']);
    });

    test('fires for an active environment picked in another window', () => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('env'), name: 'Shared', variables: [] });
      changes = 0;

      otherWindow.selectGlobalEnvironment({ environmentUid: uid('env') });
      setFocused(true);

      expect(changes).toBe(1);
    });

    test('does not fire on focus when only this window wrote', () => {
      globalEnvironmentsStore.addGlobalEnvironment({ uid: uid('env'), name: 'Mine', variables: [] });
      expect(changes).toBe(1);

      setFocused(true);

      expect(changes).toBe(1);
    });

    test('fires once for a write made elsewhere, and not when focus is lost', () => {
      otherWindow.addGlobalEnvironment({ uid: uid('env'), name: 'Shared', variables: [] });

      setFocused(false);
      expect(changes).toBe(0);

      setFocused(true);
      setFocused(true);
      expect(changes).toBe(1);
    });
  });
});
