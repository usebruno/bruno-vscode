import * as vscode from 'vscode';
import type { NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { findMcpClient, findMcpClients } from './clients';
import type { McpClient, McpClientId } from './clients';
import { BrunoMcpServerProvider, MCP_PROVIDER_ID, getMcpApi } from './server-provider';

/** Whether the user has the extension provide the server to the editor's chat; unset until they choose. */
const PROVIDED_KEY = 'bruno.mcp.providedToEditor';
const PROMPT_DISMISSED_KEY = 'bruno.mcp.setupPromptDismissed';
const LEARN_MORE_URL = 'https://github.com/usebruno/bruno-mcp#readme';

const SET_UP = 'Set Up';
const LEARN_MORE = 'Learn More';
const DO_NOT_ASK_AGAIN = 'Don\'t Ask Again';

/** `editor` is the server the extension provides itself; a client id is installed by `bruno-mcp setup`. */
interface SetupItem extends vscode.QuickPickItem {
  target: 'editor' | McpClientId;
}

/**
 * Connects the Bruno MCP server (github.com/usebruno/bruno-mcp) to the AI harnesses around the
 * extension: provides it to the editor's own chat, offers to set it up where it is missing, and
 * stays out of the way where the user already has it.
 */
export function registerMcp(context: vscode.ExtensionContext, sidebar: NativeSidebarViewProvider): void {
  // globalStorageUri is <profile>/globalStorage/<extension id>, and the editor keeps the profile's mcp.json in <profile>.
  const profileDir = vscode.Uri.joinPath(context.globalStorageUri, '..', '..');
  const isProvided = (): boolean | undefined => context.globalState.get<boolean>(PROVIDED_KEY);

  const api = getMcpApi();
  // The editor would list the server twice if the extension provided one beside the user's own config entry.
  const provider = api && new BrunoMcpServerProvider(api, sidebar, async () =>
    isProvided() === true && !(await findMcpClient('vscode', profileDir)).installed);

  if (api && provider) {
    context.subscriptions.push(provider, api.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, provider));
  }

  const setUp = async (): Promise<void> => {
    const clients = await findMcpClients(profileDir);
    const items = clients.flatMap((client) => toSetupItems(client, provider !== undefined, isProvided()));
    if (items.length === 0) {
      vscode.window.showInformationMessage(describeSetUpClients(clients) ?? 'No AI client that Bruno MCP can be set up in was found on this machine.');

      return;
    }

    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: 'Set Up Bruno MCP',
      placeHolder: describeSetUpClients(clients) ?? 'Where should Bruno MCP be available?'
    });
    if (!picked) {
      return;
    }

    const targets = picked.map((item) => item.target);
    const provide = targets.includes('editor');

    if (provider && items.some((item) => item.target === 'editor') && provide !== isProvided()) {
      await context.globalState.update(PROVIDED_KEY, provide);
      provider.refresh();

      if (provide) {
        vscode.window.showInformationMessage(`Bruno MCP is now available to chat in ${vscode.env.appName}.`);
      }
    }

    const clientIds = targets.filter((target): target is McpClientId => target !== 'editor');
    if (clientIds.length > 0) {
      // The MCP server's own installer, in a terminal so its output and next steps are the user's to read.
      const terminal = vscode.window.createTerminal({ name: 'Bruno MCP Setup' });
      terminal.show();
      terminal.sendText(`npx -y @usebruno/mcp setup ${clientIds.map((id) => `--client ${id}`).join(' ')}`);
    }
  };

  context.subscriptions.push(vscode.commands.registerCommand('bruno.setupMcp', setUp));

  void (async () => {
    // Someone who turned the editor's AI features off is not asked about one; the command stays available.
    const isAiDisabled = vscode.workspace.getConfiguration('chat').get<boolean>('disableAIFeatures', false);
    if (isAiDisabled || isProvided() !== undefined || context.globalState.get<boolean>(PROMPT_DISMISSED_KEY, false)) {
      return;
    }

    const clients = await findMcpClients(profileDir);
    const hasTarget = provider !== undefined || clients.some((client) => client.present);
    if (clients.some((client) => client.installed) || !hasTarget || (await sidebar.listCollections()).length === 0) {
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      'Bruno MCP lets AI agents such as GitHub Copilot read, edit and run the requests in your Bruno collections.',
      SET_UP, LEARN_MORE, DO_NOT_ASK_AGAIN
    );

    if (choice === SET_UP) {
      await setUp();
    } else if (choice === LEARN_MORE) {
      await vscode.env.openExternal(vscode.Uri.parse(LEARN_MORE_URL));
    } else if (choice === DO_NOT_ASK_AGAIN) {
      await context.globalState.update(PROMPT_DISMISSED_KEY, true);
    }
  })();
}

/** The rows `client` adds to the setup picker: none when it already has the server in its own config, or is not on this machine. */
function toSetupItems(client: McpClient, canProvide: boolean, isProvided: boolean | undefined): SetupItem[] {
  if (client.installed) {
    return [];
  }

  if (client.id === 'vscode' && canProvide) {
    return [{
      target: 'editor',
      label: `${vscode.env.appName} (${client.label})`,
      detail: 'Provided by the Bruno extension, for the collections in the Bruno sidebar',
      // Picked while it is on, so that clearing it turns it off, and as the suggestion until the user has chosen.
      picked: isProvided !== false,
      description: isProvided ? 'On' : ''
    }];
  }

  return client.present ? [{ target: client.id, label: client.label, detail: 'Added to its user configuration by Bruno MCP\'s installer' }] : [];
}

function describeSetUpClients(clients: McpClient[]): string | undefined {
  const labels = clients.filter((client) => client.installed).map((client) => client.label);

  return labels.length > 0 ? `Bruno MCP is already set up in ${labels.join(', ')}` : undefined;
}
