import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { findCollectionConfig } from '../../views/NativeSidebarViewProvider';
import type { CollectionRoot, Entity } from '../../views/NativeSidebarViewProvider';
import type { ChatToolApi } from '../utils/tool-api';
import { SHOW_COLLECTION_TOOL, registerShowCollectionTool } from './show-collection';

vi.mock('../../views/NativeSidebarViewProvider', () => ({ findCollectionConfig: vi.fn() }));

type ShowCollectionTool = Parameters<ChatToolApi['lm']['registerTool']>[1];

const api = vscode as unknown as { lm?: unknown; LanguageModelToolResult?: unknown; LanguageModelTextPart?: unknown };
const workspace = vscode.workspace as unknown as { getWorkspaceFolder?: unknown };
const token = {} as vscode.CancellationToken;

class LanguageModelTextPart {
  constructor(public value: string) {}
}

class LanguageModelToolResult {
  constructor(public content: unknown[]) {}
}

const NEW_COLLECTION = '/Users/me/.copilot/chats/c1/orders';

/** The collections the sidebar shows, by folder path. Adding one to `opened` puts it there on the next refresh. */
let shown: Record<string, string>;
let opened: string[];
const refresh = vi.fn();
const reveal = vi.fn();
const add = vi.fn(async (uri: vscode.Uri) => {
  opened.push(uri.path);

  return true;
});

const root = (path: string, name: string) => ({ label: name, uri: vscode.Uri.file(path) }) as unknown as Entity;

/** An editor whose chat takes tools from extensions; returns the tool it is given. */
function registerInChatEditor(): ShowCollectionTool {
  const registerTool = vi.fn().mockReturnValue({ dispose: vi.fn() });
  Object.assign(api, { lm: { registerTool }, LanguageModelToolResult, LanguageModelTextPart });

  registerShowCollectionTool(
    { subscriptions: [] } as unknown as vscode.ExtensionContext,
    {
      listCollections: async () => Object.entries(shown)
        .map(([path, name]) => ({ name, uri: vscode.Uri.file(path) }) as unknown as CollectionRoot),
      findRootEntity: async ({ path }) => {
        const folder = Object.keys(shown).find((dir) => path === dir || path.startsWith(`${dir}/`));

        return folder === undefined ? undefined : root(folder, shown[folder]);
      },
      refresh
    },
    { reveal },
    { add }
  );
  expect(registerTool).toHaveBeenCalledWith(SHOW_COLLECTION_TOOL, expect.anything());

  return registerTool.mock.calls[0]?.[1];
}

beforeEach(() => {
  shown = { '/apis/payments': 'Payments' };
  opened = [];
  // The sidebar reads what was opened when it is refreshed, under the name in the collection's config.
  refresh.mockImplementation(() => opened.forEach((path) => {
    shown[path] = 'Orders API';
  }));
  // Outside any workspace folder, unless a test says otherwise.
  workspace.getWorkspaceFolder = vi.fn().mockReturnValue(undefined);
  vi.mocked(findCollectionConfig).mockImplementation(async ({ path }) => {
    const isCollection = path === NEW_COLLECTION || path.startsWith('/apis/payments');

    return isCollection ? vscode.Uri.file(`${path}/opencollection.yml`) : undefined;
  });
});

afterEach(() => {
  delete api.lm;
  delete api.LanguageModelToolResult;
  delete api.LanguageModelTextPart;
  delete workspace.getWorkspaceFolder;
  vi.clearAllMocks();
});

describe('the show collection chat tool', () => {
  it('is not registered in an editor whose chat takes no tools from extensions', () => {
    const subscriptions: vscode.Disposable[] = [];

    registerShowCollectionTool(
      { subscriptions } as unknown as vscode.ExtensionContext,
      { listCollections: vi.fn(), findRootEntity: vi.fn(), refresh },
      { reveal },
      { add }
    );

    expect(subscriptions).toEqual([]);
  });

  it('asks before adding a collection folder the sidebar does not show', async () => {
    const tool = registerInChatEditor();

    const prepared = await tool.prepareInvocation({ input: { collection: NEW_COLLECTION } });

    expect(prepared?.invocationMessage).toBe('Adding "orders" to the Bruno sidebar');
    expect(prepared?.confirmationMessages?.title).toBe('Add this collection to the Bruno sidebar?');
    expect(prepared?.confirmationMessages?.message.value).toBe(`"orders" at ${NEW_COLLECTION}`);
    expect(add).not.toHaveBeenCalled();
  });

  it('adds a collection from outside the workspace and selects it, leaving the focus in the chat', async () => {
    const tool = registerInChatEditor();

    const result = await tool.invoke({ input: { collection: NEW_COLLECTION } }, token);

    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: NEW_COLLECTION }));
    expect(reveal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ label: 'Orders API' }),
      { select: true, focus: false, expand: true }
    );
    expect(result.content).toEqual([
      new LanguageModelTextPart(`Added "Orders API" to the Bruno sidebar. Requests written to ${NEW_COLLECTION} appear there by themselves`)
    ]);
  });

  it('leaves a collection inside a workspace folder to the sidebar\'s own scan', async () => {
    const tool = registerInChatEditor();
    workspace.getWorkspaceFolder = vi.fn().mockReturnValue({ uri: vscode.Uri.file('/Users/me/.copilot') });
    refresh.mockImplementation(() => {
      shown[NEW_COLLECTION] = 'Orders API';
    });

    await tool.invoke({ input: { collection: NEW_COLLECTION } }, token);

    expect(add).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledOnce();
  });

  it.each([
    ['its name', 'payments'],
    ['its folder path', '/apis/payments'],
    ['its folder path with a trailing slash', '/apis/payments/']
  ])('selects a collection the sidebar already shows, given %s, without asking', async (_given, collection) => {
    const tool = registerInChatEditor();

    const prepared = await tool.prepareInvocation({ input: { collection } });
    const result = await tool.invoke({ input: { collection } }, token);

    expect(prepared).toEqual({ invocationMessage: 'Showing "Payments" in the Bruno sidebar' });
    expect(add).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ label: 'Payments' }),
      { select: true, focus: false, expand: true }
    );
    expect(result.content).toEqual([
      new LanguageModelTextPart('"Payments" is in the Bruno sidebar, and is selected there now')
    ]);
  });

  it.each([
    [
      { collection: '/apis/payments/nested' },
      '"nested" is inside the collection "Payments", which the Bruno sidebar already shows'
    ],
    [
      { collection: '/tmp/not-a-collection' },
      'No collection "/tmp/not-a-collection" in the Bruno sidebar. It has: Payments. bruno_show_collection adds one that is not there, given its folder: the one holding opencollection.yml or bruno.json'
    ],
    [
      { collection: 'Orders' },
      'No collection "Orders" in the Bruno sidebar. It has: Payments'
    ],
    [
      {},
      'No collection "" in the Bruno sidebar'
    ]
  ])('asks nothing and adds nothing for %j', async (input, message) => {
    const tool = registerInChatEditor();

    expect(await tool.prepareInvocation({ input })).toBeUndefined();
    await expect(tool.invoke({ input }, token)).rejects.toThrow(message);
    expect(add).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it('says so when the sidebar cannot read the collection it was given', async () => {
    const tool = registerInChatEditor();
    refresh.mockImplementation(() => {});

    const invoked = tool.invoke({ input: { collection: NEW_COLLECTION } }, token);

    await expect(invoked).rejects.toThrow(`Bruno could not read the collection at ${NEW_COLLECTION}`);
    expect(reveal).not.toHaveBeenCalled();
  });
});
