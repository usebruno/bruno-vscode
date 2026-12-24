import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { CollectionRoot } from '../views/NativeSidebarViewProvider';
import { BrunoMcpServerProvider, getMcpApi, serverArgs } from './server-provider';
import type { McpApi } from './server-provider';

class McpStdioServerDefinition {
  constructor(public readonly label: string, public command: string, public args: string[] = []) {}
}

const api: McpApi = {
  lm: { registerMcpServerDefinitionProvider: vi.fn() },
  McpStdioServerDefinition
};

function collection(uri: vscode.Uri): CollectionRoot {
  return { uid: uri.path, name: uri.path, uri, format: 'bru', ignore: [], source: 'workspace', available: true };
}

/** A sidebar showing `collections`, which the test can change before repainting the tree. */
function createSidebar(collections: CollectionRoot[]) {
  const treeChanges = new vscode.EventEmitter<CollectionRoot | undefined>();

  return {
    collections,
    listCollections: vi.fn(async function (this: { collections: CollectionRoot[] }) {
      return this.collections;
    }),
    onDidChangeTreeData: treeChanges.event as unknown as BrunoMcpServerProvider['sidebar']['onDidChangeTreeData'],
    repaint: (element?: CollectionRoot) => treeChanges.fire(element)
  };
}

/** Lets the provider finish what a tree repaint started. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('serverArgs', () => {
  it('scopes the server to each collection', () => {
    expect(serverArgs(['/apis/payments', '/apis/users'])).toEqual([
      '-y',
      '@usebruno/mcp',
      '--collection',
      '/apis/payments',
      '--collection',
      '/apis/users'
    ]);
  });

  it('starts the server empty, without its own discovery, when there is no collection', () => {
    expect(serverArgs([])).toEqual(['-y', '@usebruno/mcp', '--no-cwd-discovery', '--no-auto-discovery']);
  });
});

describe('getMcpApi', () => {
  it('is undefined in an editor without the MCP API', () => {
    expect(getMcpApi()).toBeUndefined();
  });
});

describe('BrunoMcpServerProvider', () => {
  const workspace = vscode.workspace as { fs?: unknown };
  /** Paths of the files that exist on the test's disk. */
  let files: string[];

  beforeEach(() => {
    files = ['/apis/payments/bruno.json', '/apis/users/opencollection.yml'];
    workspace.fs = {
      stat: vi.fn(async (uri: vscode.Uri) => {
        if (!files.includes(uri.path)) {
          throw new Error('FileNotFound');
        }
      })
    };
  });

  afterEach(() => {
    delete workspace.fs;
  });

  it('provides one server scoped to the sidebar\'s collections', async () => {
    const sidebar = createSidebar([
      collection(vscode.Uri.file('/apis/payments')),
      collection(vscode.Uri.file('/apis/users'))
    ]);
    const provider = new BrunoMcpServerProvider(api, sidebar, async () => true);

    expect(await provider.provideMcpServerDefinitions()).toEqual([
      new McpStdioServerDefinition('Bruno', 'npx', serverArgs(['/apis/payments', '/apis/users']))
    ]);
  });

  it('leaves out collections the server cannot open', async () => {
    files = ['/apis/payments/bruno.json', '/apis/legacy/opencollection.yaml'];
    const remote = vscode.Uri.from({ scheme: 'vscode-vfs', path: '/apis/remote' });
    const sidebar = createSidebar([
      collection(vscode.Uri.file('/apis/payments')),
      collection(vscode.Uri.file('/apis/legacy')),
      collection(remote)
    ]);
    const provider = new BrunoMcpServerProvider(api, sidebar, async () => true);

    const [server] = await provider.provideMcpServerDefinitions();

    expect(server?.args).toEqual(serverArgs(['/apis/payments']));
  });

  it.each([
    ['shows no collection', () => []],
    ['shows only collections the server cannot open', () => [collection(vscode.Uri.file('/apis/legacy'))]]
  ])('provides an empty server, for creating a collection through it, when the sidebar %s', async (_state, collections) => {
    files = ['/apis/legacy/opencollection.yaml'];
    const provider = new BrunoMcpServerProvider(api, createSidebar(collections()), async () => true);

    expect(await provider.provideMcpServerDefinitions()).toEqual([
      new McpStdioServerDefinition('Bruno', 'npx', serverArgs([]))
    ]);
  });

  it('provides nothing, and does not scan for collections, while the server is not wanted', async () => {
    const sidebar = createSidebar([collection(vscode.Uri.file('/apis/payments'))]);
    const provider = new BrunoMcpServerProvider(api, sidebar, async () => false);

    expect(await provider.provideMcpServerDefinitions()).toEqual([]);
    expect(sidebar.listCollections).not.toHaveBeenCalled();
  });

  it('announces a change when the sidebar\'s collections change, and only then', async () => {
    const payments = collection(vscode.Uri.file('/apis/payments'));
    const sidebar = createSidebar([payments]);
    const provider = new BrunoMcpServerProvider(api, sidebar, async () => true);
    const onChange = vi.fn();
    provider.onDidChangeMcpServerDefinitions(onChange);
    await provider.provideMcpServerDefinitions();

    sidebar.repaint();
    sidebar.repaint(payments);
    await settle();
    expect(onChange).not.toHaveBeenCalled();

    sidebar.collections = [payments, collection(vscode.Uri.file('/apis/users'))];
    sidebar.repaint(payments);
    await settle();
    expect(onChange).not.toHaveBeenCalled();

    sidebar.repaint();
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('stops following the sidebar once disposed', async () => {
    const sidebar = createSidebar([collection(vscode.Uri.file('/apis/payments'))]);
    const provider = new BrunoMcpServerProvider(api, sidebar, async () => true);
    const onChange = vi.fn();
    provider.onDidChangeMcpServerDefinitions(onChange);
    await provider.provideMcpServerDefinitions();

    provider.dispose();
    sidebar.collections = [];
    sidebar.repaint();
    await settle();

    expect(onChange).not.toHaveBeenCalled();
  });
});
