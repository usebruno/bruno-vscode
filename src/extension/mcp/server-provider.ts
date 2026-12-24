import * as vscode from 'vscode';
import type { CollectionRoot, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { doesItExist } from '../utils/file';

/** Matches `contributes.mcpServerDefinitionProviders` in package.json. */
export const MCP_PROVIDER_ID = 'bruno.mcpServer';

const SERVER_COMMAND = 'npx';
const SERVER_ARGS = ['-y', '@usebruno/mcp'];
/** Keep a server without a collection from looking for some itself: around its working directory, and in the Bruno desktop app's recent ones. */
const NO_DISCOVERY_ARGS = ['--no-cwd-discovery', '--no-auto-discovery'];
/** The config files the MCP server accepts as marking a collection; it does not know `opencollection.yaml`. */
const SERVER_COLLECTION_CONFIGS = ['opencollection.yml', 'bruno.json'];

interface McpStdioServerDefinition {
  readonly label: string;
  command: string;
  args: string[];
}

interface McpServerDefinitionProvider {
  readonly onDidChangeMcpServerDefinitions: vscode.Event<void>;
  provideMcpServerDefinitions(): Promise<McpStdioServerDefinition[]>;
}

/**
 * The part of the editor's MCP API used here. Declared by hand because the API is
 * newer than the oldest VS Code the extension supports, so `@types/vscode` lacks it.
 */
export interface McpApi {
  lm: {
    registerMcpServerDefinitionProvider(id: string, provider: McpServerDefinitionProvider): vscode.Disposable;
  };
  McpStdioServerDefinition: new (label: string, command: string, args?: string[]) => McpStdioServerDefinition;
}

/** Undefined in an editor that cannot take MCP servers from an extension. */
export function getMcpApi(): McpApi | undefined {
  const api = vscode as unknown as Partial<McpApi>;

  return api.lm?.registerMcpServerDefinitionProvider && api.McpStdioServerDefinition ? api as McpApi : undefined;
}

/**
 * Scopes the server to `collectionPaths`: with `--collection` it works on those collections and no others.
 * With none it starts empty and unscoped, so that the first collection can be created through it.
 */
export function serverArgs(collectionPaths: string[]): string[] {
  if (collectionPaths.length === 0) {
    return [...SERVER_ARGS, ...NO_DISCOVERY_ARGS];
  }

  return [...SERVER_ARGS, ...collectionPaths.flatMap((collectionPath) => ['--collection', collectionPath])];
}

function rootsOf(collections: CollectionRoot[]): string {
  return collections.map((collection) => collection.uri.toString()).join('\n');
}

/** The server runs on the extension host's machine and takes paths, so only collections on its disk qualify. */
async function collectionPaths(collections: CollectionRoot[]): Promise<string[]> {
  const local = collections.filter((collection) => collection.uri.scheme === 'file');
  const supported = await Promise.all(local.map(async ({ uri }) => {
    const configs = await Promise.all(SERVER_COLLECTION_CONFIGS.map((config) => doesItExist(vscode.Uri.joinPath(uri, config))));

    return configs.includes(true);
  }));

  return local.filter((_collection, index) => supported[index]).map((collection) => collection.uri.fsPath);
}

/**
 * Offers the Bruno MCP server to the editor's chat, scoped to the collections
 * the sidebar shows and following them as they change.
 */
export class BrunoMcpServerProvider implements McpServerDefinitionProvider, vscode.Disposable {
  private readonly api: McpApi;
  private readonly sidebar: Pick<NativeSidebarViewProvider, 'listCollections' | 'onDidChangeTreeData'>;
  private readonly isWanted: () => Promise<boolean>;

  private readonly _onDidChangeMcpServerDefinitions = new vscode.EventEmitter<void>();
  readonly onDidChangeMcpServerDefinitions: vscode.Event<void> = this._onDidChangeMcpServerDefinitions.event;

  /** The sidebar's collections when the editor last asked for the server; undefined while the server is not wanted. */
  private providedRoots?: string | undefined;
  private readonly sidebarListener: vscode.Disposable;

  /** `isWanted` says whether the server is to be offered at all; it is asked on every request for the definitions. */
  constructor(api: McpApi, sidebar: BrunoMcpServerProvider['sidebar'], isWanted: () => Promise<boolean>) {
    this.api = api;
    this.sidebar = sidebar;
    this.isWanted = isWanted;

    // A repaint of the whole tree is the only sign that the set of collections may have changed.
    this.sidebarListener = sidebar.onDidChangeTreeData((element) => {
      if (!element) {
        void this.refreshOnNewCollections();
      }
    });
  }

  async provideMcpServerDefinitions(): Promise<McpStdioServerDefinition[]> {
    if (!await this.isWanted()) {
      this.providedRoots = undefined;

      return [];
    }

    const collections = await this.sidebar.listCollections();
    this.providedRoots = rootsOf(collections);

    return [new this.api.McpStdioServerDefinition('Bruno', SERVER_COMMAND, serverArgs(await collectionPaths(collections)))];
  }

  /** Has the editor ask for the definitions again. */
  refresh(): void {
    this._onDidChangeMcpServerDefinitions.fire();
  }

  dispose(): void {
    this.sidebarListener.dispose();
    this._onDidChangeMcpServerDefinitions.dispose();
  }

  private async refreshOnNewCollections(): Promise<void> {
    if (this.providedRoots === undefined) {
      return;
    }

    if (rootsOf(await this.sidebar.listCollections()) !== this.providedRoots) {
      this.refresh();
    }
  }
}
