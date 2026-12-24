import * as vscode from 'vscode';
import os from 'node:os';
import { delimiter } from 'node:path';
import { parse } from 'jsonc-parser';
import { doesItExist, readText } from '../utils/file';

/**
 * The MCP clients (AI harnesses) the Bruno MCP server can be set up in, and
 * whether each one already has it. The ids, config locations and the name a
 * server is listed under follow `bruno-mcp setup`
 * (github.com/usebruno/bruno-mcp, src/setup/clients.ts), which does the installing.
 */
export type McpClientId = 'vscode' | 'claude-code' | 'cursor' | 'codex' | 'claude-desktop';

export interface McpClient {
  id: McpClientId;
  label: string;
  /** The client is on this machine, in the form `bruno-mcp setup` can install into. */
  present: boolean;
  /** One of the client's configs already lists the Bruno MCP server. */
  installed: boolean;
}

interface ConfigFile {
  uri: vscode.Uri;
  /** True when the file's text lists the Bruno MCP server. */
  lists: (text: string) => boolean;
}

interface ClientLocation {
  label: string;
  isPresent: () => Promise<boolean>;
  configs: ConfigFile[];
}

const SERVER_NAME = 'bruno';
/** Matches a server the user added under another name, by the package or binary it runs. */
const SERVER_PACKAGE = /@usebruno\/mcp|bruno-mcp/;
const CODEX_TABLE = new RegExp(String.raw`^\s*\[\s*mcp_servers\s*\.\s*(?:${SERVER_NAME}|"${SERVER_NAME}"|'${SERVER_NAME}')\s*\]`, 'm');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `servers` is a client's map of MCP servers by name. */
function listsBruno(servers: unknown): boolean {
  if (!isRecord(servers)) {
    return false;
  }

  return Object.entries(servers).some(([name, server]) => name === SERVER_NAME || SERVER_PACKAGE.test(JSON.stringify(server)));
}

/** For a JSON config holding its servers under `key`. Comments are tolerated: VS Code's mcp.json allows them. */
export function jsonConfigLists(key: 'mcpServers' | 'servers'): ConfigFile['lists'] {
  return (text) => {
    const config: unknown = parse(text);

    return isRecord(config) && listsBruno(config[key]);
  };
}

/** For Claude Code's `.claude.json`: servers of the user scope, and of the local scope of each of `projectDirs`. */
export function claudeCodeConfigLists(projectDirs: string[]): ConfigFile['lists'] {
  return (text) => {
    const config: unknown = parse(text);
    if (!isRecord(config)) {
      return false;
    }

    const { mcpServers, projects } = config;

    return listsBruno(mcpServers) || (isRecord(projects) && projectDirs.some((dir) => {
      const project = projects[dir];

      return isRecord(project) && listsBruno(project.mcpServers);
    }));
  };
}

/** For Codex's `config.toml`. */
export function codexConfigLists(text: string): boolean {
  return CODEX_TABLE.test(text);
}

function envDir(name: string): vscode.Uri | undefined {
  const dir = process.env[name];

  return dir ? vscode.Uri.file(dir) : undefined;
}

/** Whether `command` can be run by name, as the installer does for a client it sets up through the client's own CLI. */
async function isOnPath(command: string): Promise<boolean> {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  // Windows runs a command through any of its executable extensions.
  const extensions = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')]
    : [''];
  const candidates = dirs.flatMap((dir) => extensions.map((extension) => vscode.Uri.joinPath(vscode.Uri.file(dir), command + extension)));

  const found = await Promise.all(candidates.map(async (candidate) => {
    try {
      return ((await vscode.workspace.fs.stat(candidate)).type & vscode.FileType.File) !== 0;
    } catch {
      return false;
    }
  }));

  return found.includes(true);
}

function appDataDir(home: vscode.Uri): vscode.Uri {
  if (process.platform === 'darwin') {
    return vscode.Uri.joinPath(home, 'Library', 'Application Support');
  }

  if (process.platform === 'win32') {
    return envDir('APPDATA') ?? vscode.Uri.joinPath(home, 'AppData', 'Roaming');
  }

  return envDir('XDG_CONFIG_HOME') ?? vscode.Uri.joinPath(home, '.config');
}

/**
 * Where each client keeps its MCP servers: per user, and per workspace folder.
 * `profileDir` is the editor's user profile folder, which holds its own `mcp.json`.
 */
function locateClients(profileDir: vscode.Uri): Record<McpClientId, ClientLocation> {
  const home = vscode.Uri.file(os.homedir());
  const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri);
  const inFolders = (lists: ConfigFile['lists'], ...segments: string[]): ConfigFile[] =>
    folders.map((folder) => ({ uri: vscode.Uri.joinPath(folder, ...segments), lists }));

  const copilotHome = envDir('COPILOT_HOME') ?? vscode.Uri.joinPath(home, '.copilot');
  const cursorHome = vscode.Uri.joinPath(home, '.cursor');
  const codexHome = envDir('CODEX_HOME') ?? vscode.Uri.joinPath(home, '.codex');
  const claudeDesktopHome = vscode.Uri.joinPath(appDataDir(home), 'Claude');

  return {
    'vscode': {
      label: 'GitHub Copilot',
      isPresent: () => doesItExist(copilotHome),
      configs: [
        { uri: vscode.Uri.joinPath(copilotHome, 'mcp-config.json'), lists: jsonConfigLists('mcpServers') },
        { uri: vscode.Uri.joinPath(profileDir, 'mcp.json'), lists: jsonConfigLists('servers') },
        ...inFolders(jsonConfigLists('mcpServers'), '.mcp.json'),
        ...inFolders(jsonConfigLists('servers'), '.vscode', 'mcp.json')
      ]
    },
    'claude-code': {
      label: 'Claude Code',
      // Its config folder is no sign of it: the Claude desktop app keeps one too, and the installer goes through the CLI.
      isPresent: () => isOnPath('claude'),
      configs: [
        { uri: vscode.Uri.joinPath(home, '.claude.json'), lists: claudeCodeConfigLists(folders.map((folder) => folder.fsPath)) },
        ...inFolders(jsonConfigLists('mcpServers'), '.mcp.json')
      ]
    },
    'cursor': {
      label: 'Cursor',
      isPresent: () => doesItExist(cursorHome),
      configs: [
        { uri: vscode.Uri.joinPath(cursorHome, 'mcp.json'), lists: jsonConfigLists('mcpServers') },
        ...inFolders(jsonConfigLists('mcpServers'), '.cursor', 'mcp.json')
      ]
    },
    'codex': {
      label: 'Codex',
      isPresent: () => doesItExist(codexHome),
      configs: [{ uri: vscode.Uri.joinPath(codexHome, 'config.toml'), lists: codexConfigLists }]
    },
    'claude-desktop': {
      label: 'Claude Desktop',
      isPresent: () => doesItExist(claudeDesktopHome),
      configs: [{ uri: vscode.Uri.joinPath(claudeDesktopHome, 'claude_desktop_config.json'), lists: jsonConfigLists('mcpServers') }]
    }
  };
}

async function configLists({ uri, lists }: ConfigFile): Promise<boolean> {
  try {
    return lists(await readText(uri));
  } catch {
    // A config that is missing or cannot be read lists nothing.
    return false;
  }
}

async function inspectClient(id: McpClientId, { label, isPresent, configs }: ClientLocation): Promise<McpClient> {
  const [present, ...listed] = await Promise.all([isPresent(), ...configs.map(configLists)]);

  return { id, label, present, installed: listed.includes(true) };
}

export function findMcpClient(id: McpClientId, profileDir: vscode.Uri): Promise<McpClient> {
  return inspectClient(id, locateClients(profileDir)[id]);
}

export function findMcpClients(profileDir: vscode.Uri): Promise<McpClient[]> {
  const locations = locateClients(profileDir);

  return Promise.all((Object.keys(locations) as McpClientId[]).map((id) => inspectClient(id, locations[id])));
}
