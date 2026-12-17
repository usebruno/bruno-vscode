import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { getExportUri, getRevealAction } from './file';

const collection = vscode.Uri.file('/home/me/apis/payments');
const folder = (path: string) => ({ uri: vscode.Uri.file(path), name: path, index: 0 });

function openFolders(paths: string[], containing?: string): void {
  (vscode.workspace as { workspaceFolders?: unknown }).workspaceFolders = paths.map(folder);
  vi.mocked(vscode.workspace.getWorkspaceFolder)
    .mockReturnValue(containing ? folder(containing) : undefined);
}

describe('getExportUri', () => {
  afterEach(() => openFolders([]));

  it('starts in the workspace folder that holds the collection', () => {
    openFolders(['/home/me/web', '/home/me/apis'], '/home/me/apis');

    expect(getExportUri(collection, 'payments.zip').path).toBe('/home/me/apis/payments.zip');
  });

  it('starts in the first workspace folder for a collection outside the workspace', () => {
    openFolders(['/home/me/web', '/home/me/docs']);

    expect(getExportUri(collection, 'payments.zip').path).toBe('/home/me/web/payments.zip');
  });

  it('starts beside the collection when no folder is open', () => {
    openFolders([]);

    expect(getExportUri(collection, 'payments.zip').path).toBe('/home/me/apis/payments.zip');
  });
});

describe('getRevealAction', () => {
  const exported = vscode.Uri.file('/home/me/apis/Staging.json');
  const env = vscode.env as { uiKind: vscode.UIKind; remoteName?: string };

  afterEach(() => {
    openFolders([]);
    env.uiKind = vscode.UIKind.Desktop;
    env.remoteName = undefined;
  });

  it('shows a local file in the system\'s file manager, in the workspace or not', () => {
    expect(getRevealAction(exported)).toEqual({
      label: expect.stringMatching(/^Reveal in F/),
      command: 'revealFileInOS'
    });
  });

  it.each([
    ['a browser window', vscode.UIKind.Web, undefined],
    ['a desktop window connected to a remote', vscode.UIKind.Desktop, 'ssh-remote']
  ])('shows a workspace file in the Explorer view in %s', (_window, uiKind, remoteName) => {
    openFolders(['/home/me/apis'], '/home/me/apis');
    env.uiKind = uiKind;
    env.remoteName = remoteName;

    expect(getRevealAction(exported)).toEqual({
      label: 'Reveal in Explorer View',
      command: 'revealInExplorer'
    });
  });

  it('offers nothing for a file outside the workspace in a browser window', () => {
    openFolders(['/home/me/web']);
    env.uiKind = vscode.UIKind.Web;

    expect(getRevealAction(exported)).toBeUndefined();
  });
});
