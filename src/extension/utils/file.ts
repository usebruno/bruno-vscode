import * as vscode from 'vscode';
import type { CollectionFormat } from '../../utils/collection';

/**
 * URI and file helpers that stay inside the VS Code API.
 *
 * Unlike ./filesystem (Node fs/path), nothing here touches the local disk
 * directly, so callers work on any scheme VS Code can open: file://,
 * vscode-remote://, vscode-vfs://, and so on.
 */

/** Per-format metadata files that live beside requests but are not requests. */
export const META_FILES: Record<CollectionFormat, string[]> = {
  bru: ['collection.bru', 'folder.bru', 'bruno.json'],
  yml: ['opencollection.yml', 'opencollection.yaml', 'folder.yml', 'bruno.json']
};

// What each platform's VS Code calls showing a file in the system's file manager
const REVEAL_IN_OS_LABEL = process.platform === 'darwin'
  ? 'Reveal in Finder'
  : process.platform === 'win32' ? 'Reveal in File Explorer' : 'Reveal in File Manager';

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

export function basename(uri: vscode.Uri): string {
  return uri.path.split('/').filter(Boolean).pop() ?? '';
}

export function dirname(uri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(uri, '..');
}

/** True when `uri` is strictly inside `root`, matching whole path segments. */
export function isInside(uri: vscode.Uri, root: vscode.Uri): boolean {
  return (
    uri.scheme === root.scheme
    && uri.authority === root.authority
    // Makes sure `/ws/api` contains something like `/ws/api/v2` but not `/ws/api-tests`.
    && uri.path.startsWith(root.path.replace(/\/$/, '') + '/')
  );
}

/** `uri` without a trailing slash, so two spellings of one directory compare equal. */
export function normalizeDir(uri: vscode.Uri): vscode.Uri {
  const path = uri.path.replace(/\/+$/, '');

  return path === uri.path ? uri : uri.with({ path: path || '/' });
}

/** True when both URIs name the same directory, ignoring a trailing slash. */
export function isSameDir(a: vscode.Uri, b: vscode.Uri): boolean {
  return normalizeDir(a).toString() === normalizeDir(b).toString();
}

export async function readText(uri: vscode.Uri): Promise<string> {
  return textDecoder.decode(await vscode.workspace.fs.readFile(uri));
}

export function writeText(uri: vscode.Uri, content: string): Thenable<void> {
  return vscode.workspace.fs.writeFile(uri, textEncoder.encode(content));
}

export async function doesItExist(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);

    return true;
  } catch {
    return false;
  }
}

/**
 * Move `uri` to the trash. Where its file system has none, as on code-server, ask to delete it
 * permanently instead. False when the user keeps it. Throws when it is already gone or read-only.
 */
export async function moveToTrash(uri: vscode.Uri, label: string): Promise<boolean> {
  const DELETE_PERMANENT = 'Delete Permanently';

  try {
    await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });

    return true;
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'NoPermissions') {
      throw error;
    }

    // VS Code reports a missing trash before a missing file, so the error alone can't tell
    await vscode.workspace.fs.stat(uri);

    const answer = await vscode.window.showWarningMessage(
      `Couldn't move "${label}" to the trash. Delete it permanently?`,
      { modal: true, detail: `${error instanceof Error ? error.message : String(error)}\n\nThis can't be undone.` },
      DELETE_PERMANENT
    );
    if (answer !== DELETE_PERMANENT) {
      return false;
    }

    await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: false });

    return true;
  }
}

/**
 * Where a save dialog for an export of `collection` starts.
 */
export function getExportUri(collection: vscode.Uri, fileName: string): vscode.Uri {
  const folder = vscode.workspace.getWorkspaceFolder(collection) ?? vscode.workspace.workspaceFolders?.[0];

  return vscode.Uri.joinPath(folder?.uri ?? dirname(collection), fileName);
}

/**
 * How a notification can show `uri` to the user: in the system's file manager,
 * or in the Explorer view in a browser or remote window.
 * Undefined when neither can show it.
 */
export function getRevealAction(uri: vscode.Uri): { label: string; command: string } | undefined {
  if (vscode.env.uiKind === vscode.UIKind.Web || vscode.env.remoteName !== undefined) {
    return vscode.workspace.getWorkspaceFolder(uri)
      ? { label: 'Reveal in Explorer View', command: 'revealInExplorer' }
      : undefined;
  }

  return uri.scheme === 'file' ? { label: REVEAL_IN_OS_LABEL, command: 'revealFileInOS' } : undefined;
}

/** Next seq for a new item in `dir`: one past the number of requests already there. */
export async function getNextSequenceNumber(dir: vscode.Uri, format: CollectionFormat): Promise<number> {
  const entries = await vscode.workspace.fs.readDirectory(dir);
  const requests = entries.filter(([name, type]) =>
    (type & vscode.FileType.File) && name.endsWith(`.${format}`) && !META_FILES[format].includes(name));

  return requests.length + 1;
}
