import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { globalEnvironmentsStore } from '../../store/global-environments';
import type { CollectionRoot } from '../../views/NativeSidebarViewProvider';
import type { ChatToolApi } from '../utils/tool-api';
import { ENVIRONMENTS_TOOL, registerEnvironmentsTool } from './environments';

const selectedEnvironments = new Map<string, string>();

vi.mock('../../store/global-environments', () => ({
  globalEnvironmentsStore: { getActiveGlobalEnvironmentUid: vi.fn(), getGlobalEnvironments: vi.fn() }
}));
vi.mock('../../store/ui-state-snapshot', () => ({
  default: class {
    findByPathname(pathname: string) {
      return { pathname, selectedEnvironment: selectedEnvironments.get(pathname) };
    }
  }
}));

type EnvironmentsTool = Parameters<ChatToolApi['lm']['registerTool']>[1];

const api = vscode as unknown as { lm?: unknown; LanguageModelToolResult?: unknown; LanguageModelTextPart?: unknown };
const workspace = vscode.workspace as { fs?: unknown };
const token = {} as vscode.CancellationToken;

class LanguageModelTextPart {
  constructor(public value: string) {}
}

class LanguageModelToolResult {
  constructor(public content: unknown[]) {}
}

const payments = { name: 'Payments', uri: vscode.Uri.file('/apis/payments'), format: 'bru' } as unknown as CollectionRoot;
const orders = { name: 'Orders', uri: vscode.Uri.file('/apis/orders'), format: 'yml' } as unknown as CollectionRoot;

/**
 * An editor whose chat takes tools from extensions, with Payments and Orders in the sidebar;
 * returns the tool it is given.
 */
function registerInChatEditor(): EnvironmentsTool {
  const registerTool = vi.fn().mockReturnValue({ dispose: vi.fn() });
  Object.assign(api, { lm: { registerTool }, LanguageModelToolResult, LanguageModelTextPart });

  registerEnvironmentsTool(
    { subscriptions: [] } as unknown as vscode.ExtensionContext,
    { listCollections: async () => [payments, orders] }
  );
  expect(registerTool).toHaveBeenCalledWith(ENVIRONMENTS_TOOL, expect.anything());

  return registerTool.mock.calls[0]?.[1];
}

const reported = async (tool: EnvironmentsTool, input: object = {}) => {
  const { content } = await tool.invoke({ input }, token);

  return JSON.parse((content[0] as LanguageModelTextPart).value);
};

beforeEach(() => {
  vi.mocked(globalEnvironmentsStore.getActiveGlobalEnvironmentUid).mockReturnValue(null);
  vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([]);
  selectedEnvironments.clear();

  // Payments has two environments and a stray file; Orders has no `environments` folder.
  workspace.fs = {
    stat: vi.fn(async ({ path }: vscode.Uri) => {
      if (path !== '/apis/payments/environments') {
        throw new Error('not found');
      }

      return { type: vscode.FileType.Directory };
    }),
    readDirectory: vi.fn(async () => [
      ['local.bru', vscode.FileType.File],
      ['staging.bru', vscode.FileType.File],
      ['notes.txt', vscode.FileType.File]
    ])
  };
});

afterEach(() => {
  delete workspace.fs;
  delete api.lm;
  delete api.LanguageModelToolResult;
  delete api.LanguageModelTextPart;
});

describe('the selected environments chat tool', () => {
  it('is not registered in an editor whose chat takes no tools from extensions', () => {
    const subscriptions: vscode.Disposable[] = [];

    registerEnvironmentsTool({ subscriptions } as unknown as vscode.ExtensionContext, { listCollections: vi.fn() });

    expect(subscriptions).toEqual([]);
  });

  it('runs without asking the user', async () => {
    const prepared = await registerInChatEditor().prepareInvocation({ input: {} });

    expect(prepared).toEqual({ invocationMessage: 'Reading the environments selected in Bruno' });
  });

  it('reports the selected environment of every collection in the sidebar', async () => {
    selectedEnvironments.set('/apis/payments', 'staging');

    expect(await reported(registerInChatEditor())).toEqual({
      collections: [
        { name: 'Payments', path: '/apis/payments', environments: ['local', 'staging'], selectedEnvironment: 'staging' },
        { name: 'Orders', path: '/apis/orders', environments: [], selectedEnvironment: null }
      ],
      globalEnvironment: null
    });
  });

  it('reports no selection when the selected environment is gone', async () => {
    selectedEnvironments.set('/apis/payments', 'deleted-since');

    const { collections } = await reported(registerInChatEditor(), { collection: 'payments' });

    expect(collections).toEqual([
      { name: 'Payments', path: '/apis/payments', environments: ['local', 'staging'], selectedEnvironment: null }
    ]);
  });

  it('names the active global environment and its enabled variables, without a value', async () => {
    vi.mocked(globalEnvironmentsStore.getActiveGlobalEnvironmentUid).mockReturnValue('g2');
    vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([
      { uid: 'g1', name: 'Personal', variables: [] },
      {
        uid: 'g2',
        name: 'Team',
        variables: [
          { uid: 'v1', name: 'apiKey', value: 'sk-secret-value', type: 'text', enabled: true, secret: true },
          { uid: 'v2', name: 'region', value: 'eu', type: 'text', enabled: true },
          { uid: 'v3', name: 'unused', value: 'x', type: 'text', enabled: false }
        ]
      }
    ]);
    const tool = registerInChatEditor();

    const { content } = await tool.invoke({ input: {} }, token);

    expect((await reported(tool)).globalEnvironment).toEqual({ name: 'Team', variables: ['apiKey', 'region'] });
    expect((content[0] as LanguageModelTextPart).value).not.toContain('sk-secret-value');
  });

  it('tells the model which collections there are when it names one that is not in the sidebar', async () => {
    const invoked = registerInChatEditor().invoke({ input: { collection: 'Billing' } }, token);

    await expect(invoked).rejects.toThrow('No collection "Billing" in the Bruno sidebar. It has: Payments, Orders');
  });
});
