import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { findMcpClient, findMcpClients } from './clients';
import type { McpClient } from './clients';
import { getMcpApi } from './server-provider';
import type { McpApi } from './server-provider';
import { registerMcp } from './setup';

vi.mock('./clients', () => ({ findMcpClient: vi.fn(), findMcpClients: vi.fn() }));
vi.mock('./server-provider', async (importOriginal) => ({
  ...await importOriginal<typeof import('./server-provider')>(),
  getMcpApi: vi.fn()
}));

const PROMPT = expect.stringContaining('Bruno MCP lets AI agents');

const window = vscode.window as typeof vscode.window & { showQuickPick: unknown; createTerminal: unknown };
const env = vscode.env as { appName?: string };
const terminal = { show: vi.fn(), sendText: vi.fn() };

function client(id: McpClient['id'], label: string, state: Partial<McpClient> = {}): McpClient {
  return { id, label, present: false, installed: false, ...state };
}

/** What the machine has: by default Claude Code and Cursor, neither with Bruno MCP. */
function haveClients(...changed: McpClient[]): void {
  const clients = [
    client('vscode', 'GitHub Copilot'),
    client('claude-code', 'Claude Code', { present: true }),
    client('cursor', 'Cursor', { present: true }),
    client('codex', 'Codex')
  ].map((known) => changed.find(({ id }) => id === known.id) ?? known);

  vi.mocked(findMcpClients).mockResolvedValue(clients);
  vi.mocked(findMcpClient).mockImplementation(async (id) => clients.find((known) => known.id === id) as McpClient);
}

/** An editor that takes MCP servers from extensions; returns the provider it is given. */
function haveMcpApi() {
  const register = vi.fn().mockReturnValue({ dispose: vi.fn() });
  class McpStdioServerDefinition {
    constructor(public readonly label: string, public command: string, public args: string[] = []) {}
  }
  vi.mocked(getMcpApi).mockReturnValue({
    lm: { registerMcpServerDefinitionProvider: register },
    McpStdioServerDefinition
  });

  return () => register.mock.calls[0]?.[1] as Parameters<McpApi['lm']['registerMcpServerDefinitionProvider']>[1];
}

function createContext() {
  const stored = new Map<string, unknown>();

  return {
    subscriptions: [],
    globalStorageUri: vscode.Uri.file('/profile/globalStorage/bruno-api-client.bruno'),
    globalState: {
      get: (key: string, fallback?: unknown) => stored.has(key) ? stored.get(key) : fallback,
      update: async (key: string, value: unknown) => void stored.set(key, value)
    }
  } as unknown as vscode.ExtensionContext;
}

function createSidebar(collectionPaths = ['/apis/payments']) {
  return {
    listCollections: vi.fn().mockResolvedValue(collectionPaths.map((path) => ({ uri: vscode.Uri.file(path) }))),
    onDidChangeTreeData: vi.fn().mockReturnValue({ dispose: vi.fn() })
  } as unknown as NativeSidebarViewProvider;
}

/** Answers the next prompt with `choice`, and resolves once the flow behind that answer has finished. */
function answerPrompt(choice: string | undefined): Promise<void> {
  return new Promise((resolve) => {
    vi.mocked(vscode.window.showInformationMessage).mockImplementationOnce(async () => {
      // The flow continues from the awaited prompt; a macrotask later it has run to its end.
      setTimeout(resolve, 0);

      return choice as never;
    });
  });
}

const runSetupCommand = () => {
  const [, handler] = vi.mocked(vscode.commands.registerCommand).mock.calls
    .find(([command]) => command === 'bruno.setupMcp') ?? [];

  return (handler as () => Promise<void>)();
};

/** Waits for the activation-time check that ends without a prompt. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('registerMcp', () => {
  const workspace = vscode.workspace as { fs?: unknown };

  beforeEach(() => {
    haveClients();
    env.appName = 'Visual Studio Code';
    window.showQuickPick = vi.fn().mockResolvedValue(undefined);
    window.createTerminal = vi.fn().mockReturnValue(terminal);
    workspace.fs = { stat: vi.fn().mockResolvedValue({}) };
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.mocked(getMcpApi).mockReset();
    delete workspace.fs;
  });

  describe('prompt when a Bruno workspace opens', () => {
    it('offers the setup when no client has Bruno MCP', async () => {
      const answered = answerPrompt(undefined);
      registerMcp(createContext(), createSidebar());
      await answered;

      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(PROMPT, 'Set Up', 'Learn More', 'Don\'t Ask Again');
    });

    it.each<[string, () => void, string[]]>([
      [
        'a client already has Bruno MCP',
        () => haveClients(client('cursor', 'Cursor', { present: true, installed: true })),
        ['/apis/payments']
      ],
      [
        'no client is on this machine',
        () => haveClients(client('claude-code', 'Claude Code'), client('cursor', 'Cursor')),
        ['/apis/payments']
      ],
      [
        'the sidebar shows no collection',
        () => haveClients(),
        []
      ]
    ])('stays quiet when %s', async (_reason, arrange, collectionPaths) => {
      arrange();
      registerMcp(createContext(), createSidebar(collectionPaths));
      await settle();

      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('stays quiet when the editor\'s AI features are turned off', async () => {
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValueOnce({
        get: (setting: string) => setting === 'disableAIFeatures'
      } as unknown as vscode.WorkspaceConfiguration);
      registerMcp(createContext(), createSidebar());
      await settle();

      expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith('chat');
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('does not ask again once told not to', async () => {
      const context = createContext();
      const answered = answerPrompt('Don\'t Ask Again');
      registerMcp(context, createSidebar());
      await answered;

      registerMcp(context, createSidebar());
      await settle();

      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    });

    it('asks again in the next session when the prompt was closed', async () => {
      const context = createContext();
      const closed = answerPrompt(undefined);
      registerMcp(context, createSidebar());
      await closed;

      const asked = answerPrompt(undefined);
      registerMcp(context, createSidebar());
      await asked;

      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
    });

    it('opens the setup picker from Set Up', async () => {
      const answered = answerPrompt('Set Up');
      registerMcp(createContext(), createSidebar());
      await answered;

      expect(window.showQuickPick).toHaveBeenCalledWith(
        [
          expect.objectContaining({ target: 'claude-code', label: 'Claude Code' }),
          expect.objectContaining({ target: 'cursor', label: 'Cursor' })
        ],
        { canPickMany: true, title: 'Set Up Bruno MCP', placeHolder: 'Where should Bruno MCP be available?' }
      );
    });
  });

  describe('Set Up Bruno MCP command', () => {
    /** Registers with the prompt already dismissed, so only the command speaks. */
    async function register(context = createContext(), sidebar = createSidebar()) {
      await context.globalState.update('bruno.mcp.setupPromptDismissed', true);
      registerMcp(context, sidebar);

      return context;
    }

    it('runs the installer for the picked clients in a terminal', async () => {
      await register();
      vi.mocked(window.showQuickPick as typeof vscode.window.showQuickPick)
        .mockImplementation(async (items) => items as never);

      await runSetupCommand();

      expect(terminal.show).toHaveBeenCalled();
      expect(terminal.sendText).toHaveBeenCalledWith('npx -y @usebruno/mcp setup --client claude-code --client cursor');
    });

    it('changes nothing when the picker is closed', async () => {
      await register();

      await runSetupCommand();

      expect(window.createTerminal).not.toHaveBeenCalled();
    });

    it('names the clients that have Bruno MCP and offers only the others', async () => {
      haveClients(client('cursor', 'Cursor', { present: true, installed: true }));
      await register();

      await runSetupCommand();

      expect(window.showQuickPick).toHaveBeenCalledWith(
        [expect.objectContaining({ target: 'claude-code' })],
        expect.objectContaining({ placeHolder: 'Bruno MCP is already set up in Cursor' })
      );
    });

    it('says so instead of opening an empty picker', async () => {
      haveClients(client('claude-code', 'Claude Code', { present: true, installed: true }), client('cursor', 'Cursor'));
      await register();

      await runSetupCommand();

      expect(window.showQuickPick).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('Bruno MCP is already set up in Claude Code');
    });

    it('provides the server to the editor\'s chat once its row is picked, and withdraws it once cleared', async () => {
      const getProvider = haveMcpApi();
      await register();
      const provider = getProvider();
      const pick = vi.mocked(window.showQuickPick as typeof vscode.window.showQuickPick);
      expect(await provider.provideMcpServerDefinitions()).toEqual([]);

      pick.mockImplementationOnce(async (items) => {
        const rows = items as unknown as { target: string }[];

        return rows.filter((item) => item.target === 'editor') as never;
      });
      await runSetupCommand();

      expect(pick).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            target: 'editor',
            label: 'Visual Studio Code (GitHub Copilot)',
            picked: true,
            description: ''
          })
        ]),
        expect.anything()
      );
      expect(window.createTerminal).not.toHaveBeenCalled();
      expect(await provider.provideMcpServerDefinitions()).toEqual([
        expect.objectContaining({ label: 'Bruno', args: ['-y', '@usebruno/mcp', '--collection', '/apis/payments'] })
      ]);

      pick.mockImplementationOnce(async () => [] as never);
      await runSetupCommand();

      expect(pick).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ target: 'editor', picked: true, description: 'On' })]),
        expect.anything()
      );
      expect(await provider.provideMcpServerDefinitions()).toEqual([]);
    });

    it('leaves the editor\'s chat to the user\'s own config entry', async () => {
      const getProvider = haveMcpApi();
      const context = await register();
      await context.globalState.update('bruno.mcp.providedToEditor', true);
      haveClients(client('vscode', 'GitHub Copilot', { present: true, installed: true }));

      expect(await getProvider().provideMcpServerDefinitions()).toEqual([]);

      await runSetupCommand();

      expect(window.showQuickPick).toHaveBeenCalledWith(
        [expect.objectContaining({ target: 'claude-code' }), expect.objectContaining({ target: 'cursor' })],
        expect.objectContaining({ placeHolder: 'Bruno MCP is already set up in GitHub Copilot' })
      );
    });
  });
});
