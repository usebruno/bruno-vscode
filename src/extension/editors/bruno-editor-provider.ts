import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { WebviewHelper } from '../webview/helper';
import { abandonRequestedSend, requestSend, runInvoke, triggerRequestedSend } from '../webview/host-requested-sends';
import { stateManager } from '../webview/state-manager';
import { findCollectionRoot } from '../utils/path';
import { generateUidBasedOnHash } from '../utils/common';
import {
  setCurrentWebview,
  clearCurrentWebview,
  handleInvoke,
  hasHandler,
  registerHandler
} from '../ipc/handlers';
import {
  openCollection,
  openCollectionForSingleRequest,
  setMessageSender as setCollectionsMessageSender
} from '../app/collections';
import {
  setMessageSender as setWatcherMessageSender,
  isCollectionRootFile,
  isFolderRootFile
} from '../app/collection-watcher';
import collectionWatcher from '../app/collection-watcher';
import { parseFileMeta } from '../utils/collection';
import { getCollectionFormat } from '../utils/filesystem';
import { defaultWorkspaceManager } from '../store/default-workspace';
import { getRuntimeVariables } from '../store/runtime-variables';
import { registerDocument, unregisterDocument } from './dirty-state-manager';

interface IpcMessage {
  type: 'invoke' | 'send';
  channel: string;
  args?: unknown[];
  requestId?: string;
}

interface CollectionLoadParams {
  filePath: string;
  collectionRoot: string;
  isVariablesMode: boolean;
  webviewPanel: vscode.WebviewPanel;
}

interface ScriptErrorFocus {
  scriptPhase: string;
  line?: number | undefined;
}

const pendingVariablesModeRequests = new Map<string, { collectionRoot: string }>();
const pendingScriptErrorFocus = new Map<string, ScriptErrorFocus>();
// The view each webview shows, so a script error can be focused in an editor that is already open
const viewDataByWebview = new Map<vscode.Webview, Record<string, unknown>>();
const webviewByFilePath = new Map<string, vscode.Webview>();

function syncTabTitleWithRequestName(
  webviewPanel: vscode.WebviewPanel,
  document: vscode.TextDocument,
  collectionRoot: string
): vscode.Disposable {
  const applyTitle = (): void => {
    try {
      const meta = parseFileMeta(document.getText(), getCollectionFormat(collectionRoot));
      const name = typeof meta?.name === 'string' ? meta.name.trim() : '';
      if (name) {
        webviewPanel.title = name;
      }
    } catch {
    }
  };

  applyTitle();

  return vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.document.uri.toString() === document.uri.toString()) {
      applyTitle();
    }
  });
}

export function setPendingVariablesMode(filePath: string, collectionRoot: string): void {
  pendingVariablesModeRequests.set(filePath, { collectionRoot });
}

export function registerScriptErrorSourceHandler(): void {
  registerHandler('renderer:reveal-script-error-source', async (args: unknown[]) => {
    const [payload] = args as [{ filePath?: string; scriptPhase?: string; line?: number }];

    if (!payload?.filePath || !payload.scriptPhase || !fs.existsSync(payload.filePath)) {
      return { success: false };
    }

    const focus: ScriptErrorFocus = { scriptPhase: payload.scriptPhase, line: payload.line };
    const key = path.normalize(payload.filePath);
    pendingScriptErrorFocus.set(key, focus);

    await vscode.commands.executeCommand(
      'vscode.openWith',
      vscode.Uri.file(payload.filePath),
      BrunoEditorProvider.viewType
    );

    const webview = webviewByFilePath.get(key);
    const viewData = webview && viewDataByWebview.get(webview);
    if (webview && viewData && pendingScriptErrorFocus.delete(key)) {
      stateManager.sendTo(webview, 'main:set-view', { ...viewData, focusScriptError: focus });
    }

    return { success: true };
  });
}

export function sendRequestFromEditor(
  uri: vscode.Uri,
  environment: string | undefined,
  token: vscode.CancellationToken
): Promise<Record<string, unknown>> {
  const itemUid = generateUidBasedOnHash(uri.fsPath);

  return requestSend(itemUid, environment, token, async () => {
    await vscode.commands.executeCommand('vscode.openWith', uri, BrunoEditorProvider.viewType);

    // An editor that already has its view sends now; one still loading sends once it is given its view.
    const webview = webviewByFilePath.get(path.normalize(uri.fsPath));
    const viewData = webview && viewDataByWebview.get(webview);
    if (webview && viewData) {
      triggerRequestedSend(
        webview,
        {
          collectionUid: String(viewData.collectionUid),
          collectionPath: String(viewData.collectionPath),
          itemUid
        }
      );
    }
  });
}

export class BrunoEditorProvider implements vscode.CustomTextEditorProvider {
  public static readonly viewType = 'bruno.requestEditor';

  constructor(private readonly context: vscode.ExtensionContext) { }

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const filePath = document.uri.fsPath;
    const fileContent = document.getText().trim();

    if (!fileContent) {
      const fileName = path.basename(filePath);
      vscode.window.showErrorMessage(
        `Cannot open "${fileName}" in Bruno editor: file is empty. Please add content or open with a text editor.`
      );
      vscode.commands.executeCommand('workbench.action.closeActiveEditor').then(() => {
        vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
      });
      return;
    }

    webviewPanel.webview.options = WebviewHelper.getWebviewOptions(this.context.extensionUri);
    webviewPanel.webview.html = WebviewHelper.getHtmlForWebview(webviewPanel.webview, this.context.extensionUri);

    stateManager.addWebview(webviewPanel.webview);

    registerDocument(document, webviewPanel.webview);
    webviewByFilePath.set(path.normalize(filePath), webviewPanel.webview);

    const collectionRoot = findCollectionRoot(filePath);

    // A request editor's tab title follows the request name; collection.bru and folder.bru keep theirs.
    // Reuses the collection-watcher detection helpers, which apply the
    // collection-root check and collection-format awareness, so the editor and
    // the watcher agree on what a given file represents.
    let titleSubscription: vscode.Disposable | undefined;
    if (
      collectionRoot
      && !isCollectionRootFile(filePath, collectionRoot)
      && !isFolderRootFile(filePath, collectionRoot)
    ) {
      titleSubscription = syncTabTitleWithRequestName(webviewPanel, document, collectionRoot);
    }

    stateManager.setActiveEditorWebview(webviewPanel.webview);
    webviewPanel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        stateManager.setActiveEditorWebview(webviewPanel.webview);
      }
    });

    const { webview } = webviewPanel;

    webviewPanel.onDidDispose(() => {
      titleSubscription?.dispose();
      stateManager.removeWebview(webview);
      unregisterDocument(document.uri.fsPath);
      abandonRequestedSend(generateUidBasedOnHash(document.uri.fsPath));
      viewDataByWebview.delete(webview);
      webviewByFilePath.delete(path.normalize(document.uri.fsPath));
    });

    const pendingVariables = pendingVariablesModeRequests.get(filePath);
    if (pendingVariables) {
      pendingVariablesModeRequests.delete(filePath);
    }
    const isVariablesMode = !!pendingVariables;

    webviewPanel.webview.onDidReceiveMessage((message: IpcMessage) => {
      this._handleMessage(webviewPanel.webview, document, message);
    });

    // Start collection loading immediately in parallel with webview initialization.
    if (collectionRoot) {
      this._loadCollection({
        filePath,
        collectionRoot,
        isVariablesMode,
        webviewPanel
      });
    }
  }

  private async _loadCollection(pending: CollectionLoadParams): Promise<void> {
    const { filePath, collectionRoot, isVariablesMode, webviewPanel } = pending;

    const fileName = path.basename(filePath);
    const isCollectionFile = fileName === 'collection.bru' || fileName === 'opencollection.yml';
    const isFolderFile = fileName === 'folder.bru' || fileName === 'folder.yml';

    let effectiveRoot: string;
    if (isFolderFile && !isVariablesMode) {
      effectiveRoot = findCollectionRoot(path.dirname(filePath)) || collectionRoot;
    } else {
      effectiveRoot = collectionRoot;
    }

    const webviewSender = (channel: string, ...args: unknown[]) => {
      stateManager.sendTo(webviewPanel.webview, channel, ...args);
    };

    const originalBroadcastSender = (channel: string, ...args: unknown[]) => {
      stateManager.broadcast(channel, ...args);
    };

    try {
      let collectionUid: string | null = null;

      if (isVariablesMode) {
        setCollectionsMessageSender(webviewSender);
        setWatcherMessageSender(webviewSender);

        await openCollection(collectionWatcher, collectionRoot);

        setCollectionsMessageSender(originalBroadcastSender);
        setWatcherMessageSender(originalBroadcastSender);

        collectionUid = generateUidBasedOnHash(collectionRoot);
      } else {
        collectionUid = await openCollectionForSingleRequest(
          collectionWatcher,
          effectiveRoot,
          filePath,
          {},
          webviewSender
        );
      }

      if (collectionUid) {
        await defaultWorkspaceManager.addCollectionToWorkspace(effectiveRoot);

        let isAppFile = false;
        if (!isCollectionFile && !isFolderFile && !isVariablesMode) {
          try {
            const format = getCollectionFormat(collectionRoot);
            const fileContent = await fs.promises.readFile(filePath, 'utf8');
            const meta = parseFileMeta(fileContent, format);
            if (meta && meta.type === 'app') {
              isAppFile = true;
            }
          } catch (err) {
            // If we can't read/parse, fall through to the default request view.
          }
        }

        let viewData: {
          viewType: string;
          collectionUid: string;
          collectionPath: string;
          itemUid?: string;
          folderUid?: string;
        };

        if (isVariablesMode) {
          viewData = {
            viewType: 'variables',
            collectionUid,
            collectionPath: effectiveRoot
          };
        } else if (isCollectionFile) {
          viewData = {
            viewType: 'collection-settings',
            collectionUid,
            collectionPath: effectiveRoot
          };
        } else if (isFolderFile) {
          const folderPath = path.dirname(filePath);
          viewData = {
            viewType: 'folder-settings',
            collectionUid,
            collectionPath: effectiveRoot,
            folderUid: generateUidBasedOnHash(folderPath)
          };
        } else if (isAppFile) {
          viewData = {
            viewType: 'app-unsupported',
            collectionUid,
            collectionPath: collectionRoot,
            itemUid: generateUidBasedOnHash(filePath)
          };
        } else {
          viewData = {
            viewType: 'request',
            collectionUid,
            collectionPath: effectiveRoot,
            itemUid: generateUidBasedOnHash(filePath)
          };
        }

        viewDataByWebview.set(webviewPanel.webview, viewData);

        const focusKey = path.normalize(filePath);
        const focusScriptError = pendingScriptErrorFocus.get(focusKey);
        pendingScriptErrorFocus.delete(focusKey);

        stateManager.sendTo(
          webviewPanel.webview,
          'main:set-view',
          focusScriptError ? { ...viewData, focusScriptError } : viewData
        );

        if (viewData.viewType === 'request' && viewData.itemUid) {
          triggerRequestedSend(
            webviewPanel.webview,
            {
              collectionUid,
              collectionPath: effectiveRoot,
              itemUid: viewData.itemUid
            }
          );
        }

        const runtimeVariables = getRuntimeVariables(collectionUid);
        if (Object.keys(runtimeVariables).length > 0) {
          stateManager.sendTo(webviewPanel.webview, 'main:runtime-variables-update', {
            collectionUid,
            runtimeVariables
          });
        }

        // Collection/folder settings dashboards need the full request tree (e.g.
        // the Overview shows request counts). The single-request open above only
        // loaded the clicked root file, so this webview's store has items: [] and
        // would show "0 requests". Stream the rest of the tree to this webview.
        // Unlike the shared watcher scan, loadFullCollection targets this webview
        // and has no already-scanned guard, so it works regardless of prior opens.
        if (!isVariablesMode && (isCollectionFile || isFolderFile)) {
          await collectionWatcher.loadFullCollection(effectiveRoot, collectionUid, webviewSender);
        }
      }
    } catch (error) {
      console.error('BrunoEditorProvider: Error opening collection:', error);
    }
  }

  private async _handleMessage(
    webview: vscode.Webview,
    document: vscode.TextDocument,
    message: IpcMessage
  ): Promise<void> {
    const { type, channel, args, requestId } = message;

    if (type === 'invoke' && requestId) {
      setCurrentWebview(webview);
      // A webview that was already ready has mounted again (a reload, for example) and lost its view
      const wasReady = channel === 'renderer:ready' && stateManager.isReady(webview);

      try {
        let result: unknown;

        if (hasHandler(channel)) {
          result = await runInvoke(channel, args || [], () => handleInvoke(channel, args || []));
        } else {
          result = await this._handleLocalInvoke(channel, args || [], document);
        }

        webview.postMessage({
          type: 'response',
          requestId,
          result
        });

        const viewData = viewDataByWebview.get(webview);
        if (wasReady && viewData) {
          stateManager.sendTo(webview, 'main:set-view', viewData);
        }
      } catch (error) {
        webview.postMessage({
          type: 'response',
          requestId,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      } finally {
        clearCurrentWebview();
      }
    } else if (type === 'send') {
      setCurrentWebview(webview);
      try {
        this._handleIpcSend(channel, args || []);
      } finally {
        clearCurrentWebview();
      }
    }
  }

  private async _handleLocalInvoke(channel: string, _args: unknown[], document: vscode.TextDocument): Promise<unknown> {
    switch (channel) {
      case 'renderer:get-file-content':
        return {
          path: document.uri.fsPath,
          content: document.getText()
        };

      default:
        return null;
    }
  }

  private _handleIpcSend(channel: string, args: unknown[]): void {
    switch (channel) {
      case 'open-external':
        if (typeof args[0] === 'string') {
          vscode.env.openExternal(vscode.Uri.parse(args[0]));
        }
        break;

      case 'sidebar:open-collection-runner':
        if (args[0] && typeof args[0] === 'object') {
          const { collectionPath } = args[0] as { collectionPath?: string };
          if (collectionPath) {
            vscode.commands.executeCommand('bruno.runCollection', vscode.Uri.file(collectionPath));
          }
        }
        break;

      case 'sidebar:open-collection-settings':
        if (args[0] && typeof args[0] === 'object') {
          const { collectionPath } = args[0] as { collectionPath?: string };
          if (collectionPath) {
            vscode.commands.executeCommand('bruno.openSettings', vscode.Uri.file(collectionPath));
          }
        }
        break;

      case 'sidebar:open-collection-variables':
        if (args[0] && typeof args[0] === 'object') {
          const { collectionPath } = args[0] as { collectionPath?: string };
          if (collectionPath) {
            vscode.commands.executeCommand('bruno.openVariables', vscode.Uri.file(collectionPath));
          }
        }
        break;

      case 'sidebar:open-environment-settings':
        if (args[0] && typeof args[0] === 'object') {
          const { collectionPath } = args[0] as { collectionPath?: string };
          if (collectionPath) {
            vscode.commands.executeCommand('bruno.openEnvironmentSettings', vscode.Uri.file(collectionPath));
          }
        }
        break;

      case 'sidebar:open-global-environments':
        vscode.commands.executeCommand('bruno.openGlobalEnvironments');
        break;

      case 'open-in-text-editor':
        vscode.commands.executeCommand('bruno.switchToTextEditor');
        break;
    }
  }
}
