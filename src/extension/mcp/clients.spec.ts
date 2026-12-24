import os from 'node:os';
import { delimiter, posix } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { claudeCodeConfigLists, codexConfigLists, findMcpClient, findMcpClients, jsonConfigLists } from './clients';

const brunoServer = { command: 'npx', args: ['-y', '@usebruno/mcp'] };

describe('jsonConfigLists', () => {
  it('finds the server under the name the installer gives it', () => {
    const config = JSON.stringify({ mcpServers: { bruno: { command: 'node', args: ['/src/index.js'] } } });

    expect(jsonConfigLists('mcpServers')(config)).toBe(true);
  });

  it('finds the server the user added under another name', () => {
    const config = JSON.stringify({ servers: { 'api-client': { type: 'stdio', ...brunoServer } } });

    expect(jsonConfigLists('servers')(config)).toBe(true);
  });

  it('reads a config with comments and trailing commas, as VS Code writes its mcp.json', () => {
    const config = '{\n  // my servers\n  "servers": {\n    "bruno": { "command": "npx", "args": ["-y", "@usebruno/mcp"], },\n  },\n}';

    expect(jsonConfigLists('servers')(config)).toBe(true);
  });

  it('ignores a server kept under the other client\'s key', () => {
    const config = JSON.stringify({ mcpServers: { bruno: brunoServer } });

    expect(jsonConfigLists('servers')(config)).toBe(false);
  });

  it.each([
    ['other servers only', JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'github-mcp'] } } })],
    ['no servers', '{}'],
    ['servers that are not a map', JSON.stringify({ mcpServers: ['bruno'] })],
    ['an empty file', ''],
    ['text that is not JSON', 'bruno @usebruno/mcp']
  ])('finds nothing in a config with %s', (_config, text) => {
    expect(jsonConfigLists('mcpServers')(text)).toBe(false);
  });
});

describe('claudeCodeConfigLists', () => {
  const lists = claudeCodeConfigLists(['/home/me/apis']);

  it('finds the server in the user scope', () => {
    expect(lists(JSON.stringify({ mcpServers: { bruno: brunoServer }, projects: {} }))).toBe(true);
  });

  it('finds the server in the local scope of an open folder', () => {
    const config = JSON.stringify({ projects: { '/home/me/apis': { mcpServers: { bruno: brunoServer } } } });

    expect(lists(config)).toBe(true);
  });

  it('ignores the server in the local scope of a folder that is not open', () => {
    const config = JSON.stringify({
      mcpServers: {},
      projects: { '/home/me/web': { mcpServers: { bruno: brunoServer } } }
    });

    expect(lists(config)).toBe(false);
  });
});

describe('codexConfigLists', () => {
  it.each([
    ['a bare table name', '[mcp_servers.bruno]\ncommand = "npx"\n'],
    ['a quoted table name', 'model = "o3"\r\n\r\n[mcp_servers."bruno"]\r\ncommand = "npx"\r\n']
  ])('finds the server under %s', (_name, text) => {
    expect(codexConfigLists(text)).toBe(true);
  });

  it('finds nothing among other servers', () => {
    expect(codexConfigLists('[mcp_servers.bruno-docs]\ncommand = "npx"\n\n[mcp_servers.github]\n')).toBe(false);
  });
});

describe('findMcpClient', () => {
  const workspace = vscode.workspace as { fs?: unknown };
  const profileDir = vscode.Uri.file('/profile');
  const home = os.homedir();
  const { PATH } = process.env;
  /** The test's disk: a directory, or the text of a file, by path. */
  let disk: Record<string, 'directory' | string>;

  beforeEach(() => {
    disk = {};
    process.env.PATH = ['/usr/bin', '/usr/local/bin'].join(delimiter);
    workspace.fs = {
      stat: vi.fn(async ({ path }: vscode.Uri) => {
        const entry = disk[path];
        if (entry === undefined) {
          throw new Error('FileNotFound');
        }

        return { type: entry === 'directory' ? vscode.FileType.Directory : vscode.FileType.File };
      }),
      readFile: vi.fn(async ({ path }: vscode.Uri) => {
        const entry = disk[path];
        if (entry === undefined || entry === 'directory') {
          throw new Error('FileNotFound');
        }

        return new TextEncoder().encode(entry);
      })
    };
  });

  afterEach(() => {
    process.env.PATH = PATH;
    delete workspace.fs;
  });

  it('takes Claude Code as present when its command can be run', async () => {
    disk['/usr/local/bin/claude'] = '#!/bin/sh';

    expect(await findMcpClient('claude-code', profileDir)).toEqual({
      id: 'claude-code',
      label: 'Claude Code',
      present: true,
      installed: false
    });
  });

  it.each([
    [
      'only its config folder exists, as the Claude desktop app leaves it',
      () => ({ [posix.join(home, '.claude')]: 'directory' })
    ],
    [
      'a folder on the path carries its name',
      () => ({ '/usr/local/bin/claude': 'directory' })
    ]
  ])('takes Claude Code as absent when %s', async (_reason, entries) => {
    disk = entries();

    expect((await findMcpClient('claude-code', profileDir)).present).toBe(false);
  });

  it('takes a client with a config folder as present, and reads its config for the server', async () => {
    disk[posix.join(home, '.cursor')] = 'directory';
    expect(await findMcpClient('cursor', profileDir)).toEqual({
      id: 'cursor',
      label: 'Cursor',
      present: true,
      installed: false
    });

    disk[posix.join(home, '.cursor', 'mcp.json')] = JSON.stringify({ mcpServers: { bruno: brunoServer } });
    expect(await findMcpClient('cursor', profileDir)).toEqual({
      id: 'cursor',
      label: 'Cursor',
      present: true,
      installed: true
    });
  });

  it('finds the server the editor keeps in the user profile', async () => {
    disk['/profile/mcp.json'] = JSON.stringify({ servers: { bruno: brunoServer } });

    const clients = await findMcpClients(profileDir);

    expect(clients.filter((client) => client.installed).map((client) => client.id)).toEqual(['vscode']);
  });
});
