/**
 * Custom editor for a transient (in-memory) request, opened as a virtual `bruno-transient:` document.
 * Being a custom document gives it the same dirty dot, save-on-close prompt and Save All as a saved
 * request. Renders the request from Redux state via main:set-view.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { WebviewHelper } from '../webview/helper';
import { writeCollectionConfig } from '../utils/collection-v2';
import { generateUidBasedOnHash, uuid } from '../utils/common';
import { showSaveRequestPicker } from '../utils/folder-picker';
import { posixifyPath } from '../utils/filesystem';
import { basename, doesItExist, getNextSequenceNumber, writeText } from '../utils/file';
import { parseRequest } from '../utils/parse';
import { hydrateRequestWithUuid } from '../utils/collection';
import type { NewTransientRequest } from '../../utils/collection';
import type { CollectionRoot } from '../views/NativeSidebarViewProvider';
import { stateManager } from '../webview/state-manager';
import {
  broadcastToAllWebviews,
  setCurrentWebview,
  clearCurrentWebview,
  handleInvoke,
  hasHandler
} from '../ipc/handlers';
import { loadCollectionMetadata } from '../app/collections';
import collectionWatcher from '../app/collection-watcher';

interface IpcMessage {
  type: 'invoke' | 'send';
  channel: string;
  args?: unknown[];
  requestId?: string;
}

// Max wait for the webview to answer a VS Code initiated save.
const SAVE_HANDSHAKE_MS = 5_000;

// If the tab is still open this long after a VS Code initiated save, treat it as Save All.
const CLOSE_AFTER_SAVE_MS = 500;

// Track open transient panels by item uid
const transientPanels = new Map<string, vscode.WebviewPanel>();

const savedPanels = new Set<string>();

// VS Code initiated saves awaiting the webview's transient:save-request
const pendingSaves = new Map<string, { resolve: (saved: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

/** An open transient request: what the extension knows at open, and the item once the webview reports it. */
interface OpenTransient {
  collectionUid: string;
  collectionPath: string;
  /** As given at open; `item.name` is the name as edited since. */
  name: string;
  /** Given when no item is stored yet: the webview then builds it. */
  create?: NewTransientRequest;
  /** The request as the webview last reported it; absent until it is built there. */
  item?: Record<string, unknown>;
}

// By item uid. An entry outlives its panel for the Undo grace period, so a reopen finds the item.
const openTransients = new Map<string, OpenTransient>();

/** The next free "Untitled N" among the transient requests open in `collectionUid`. */
function nextTransientName(collectionUid: string): string {
  let max = 0;

  for (const open of openTransients.values()) {
    if (open.collectionUid !== collectionUid) {
      continue;
    }

    const name = String(open.item?.name ?? open.name);
    const n = Number(/^Untitled (\d+)$/.exec(name)?.[1]);
    max = Math.max(max, n || 0);
  }

  return `Untitled ${max + 1}`;
}

async function ensureScratchCollection(context: vscode.ExtensionContext): Promise<{ uid: string; path: string }> {
  const dir = vscode.Uri.joinPath(context.globalStorageUri, 'scratch');

  if (!(await doesItExist(vscode.Uri.joinPath(dir, 'opencollection.yml')))) {
    await vscode.workspace.fs.createDirectory(dir);
    await writeCollectionConfig(dir, 'Scratch', 'yml');
  }

  return { uid: generateUidBasedOnHash(dir.fsPath), path: dir.fsPath };
}

/** Open a new unsaved request in the Scratch collection, named "Untitled N". */
export async function openScratchRequest(context: vscode.ExtensionContext, create: NewTransientRequest): Promise<void> {
  const scratch = await ensureScratchCollection(context);
  await openTransientRequestPanel(
    uuid(),
    nextTransientName(scratch.uid),
    scratch.uid,
    scratch.path,
    create
  );
}

function itemUidFromUri(uri: vscode.Uri): string {
  return uri.path.split('/')[1] ?? '';
}

class TransientRequestDocument implements vscode.CustomDocument {
  isDirty = false;

  constructor(readonly uri: vscode.Uri, readonly itemUid: string, private readonly onDispose: () => void) {}

  dispose(): void {
    this.onDispose();
  }
}

export class TransientRequestEditorProvider implements vscode.CustomEditorProvider<TransientRequestDocument> {
  public static readonly viewType = 'bruno.transientRequest';

  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.CustomDocumentContentChangeEvent<TransientRequestDocument>>();
  readonly onDidChangeCustomDocument = this.onDidChangeEmitter.event;

  private readonly documents = new Map<string, TransientRequestDocument>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  async openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext): Promise<TransientRequestDocument> {
    const itemUid = itemUidFromUri(uri);
    const document = new TransientRequestDocument(uri, itemUid, () => {
      if (this.documents.get(itemUid) === document) {
        this.documents.delete(itemUid);
      }
    });

    // Reopened after a quit or reload with unsaved changes: the backup holds the request.
    if (openContext.backupId && !openTransients.has(itemUid)) {
      try {
        const backup = await vscode.workspace.fs.readFile(vscode.Uri.parse(openContext.backupId));
        openTransients.set(itemUid, JSON.parse(Buffer.from(backup).toString('utf8')) as OpenTransient);
        document.isDirty = true;
      } catch (error) {
        console.error('TransientRequestPanel: Could not restore backup:', error);
      }
    }

    this.documents.set(itemUid, document);
    return document;
  }

  resolveCustomEditor(document: TransientRequestDocument, panel: vscode.WebviewPanel): void {
    const open = openTransients.get(document.itemUid);
    // In-memory only, so a tab restored after a reload has nothing to show.
    if (!open) {
      panel.dispose();
      return;
    }
    setupTransientPanel(this.context, panel, document.itemUid, open, this);
  }

  markDirty(itemUid: string): void {
    const document = this.documents.get(itemUid);
    if (!document) {
      return;
    }
    document.isDirty = true;
    this.onDidChangeEmitter.fire({ document });
  }

  // A custom document only goes clean via save or revert, and revert acts on the active editor.
  async markClean(itemUid: string): Promise<void> {
    const document = this.documents.get(itemUid);
    if (!document?.isDirty) {
      return;
    }
    const activeInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const isActive = activeInput instanceof vscode.TabInputCustom
      && activeInput.uri.toString() === document.uri.toString();
    if (isActive) {
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
  }

  async saveCustomDocument(document: TransientRequestDocument): Promise<void> {
    const autoSave = vscode.workspace.getConfiguration('files', document.uri).get<string>('autoSave');
    if (autoSave && autoSave !== 'off') {
      throw new vscode.CancellationError();
    }

    const panel = transientPanels.get(document.itemUid);
    if (!panel) {
      throw new vscode.CancellationError();
    }

    // The draft lives in the webview; ask it to send the item back.
    const saved = await new Promise<boolean>((resolve) => {
      // Cancels an earlier save still waiting, along with its timer.
      settlePendingSave(document.itemUid, false);
      const timer = setTimeout(() => settlePendingSave(document.itemUid, false), SAVE_HANDSHAKE_MS);
      pendingSaves.set(document.itemUid, { resolve, timer });
      stateManager.sendTo(panel.webview, 'main:trigger-save');
    });

    if (!saved) {
      // Keeps the tab open and dirty (e.g. folder picker dismissed).
      throw new vscode.CancellationError();
    }
    document.isDirty = false;
  }

  async saveCustomDocumentAs(): Promise<void> {
    throw new Error('Save As is not supported for transient requests');
  }

  async revertCustomDocument(document: TransientRequestDocument): Promise<void> {
    document.isDirty = false;
  }

  async backupCustomDocument(
    document: TransientRequestDocument,
    context: vscode.CustomDocumentBackupContext
  ): Promise<vscode.CustomDocumentBackup> {
    const open = openTransients.get(document.itemUid);
    if (open) {
      await vscode.workspace.fs.writeFile(context.destination, Buffer.from(JSON.stringify(open), 'utf8'));
    }
    return {
      id: context.destination.toString(),
      delete: () => {
        vscode.workspace.fs.delete(context.destination).then(undefined, () => {});
      }
    };
  }
}

function settlePendingSave(itemUid: string, saved: boolean): void {
  const pending = pendingSaves.get(itemUid);
  if (!pending) {
    return;
  }
  clearTimeout(pending.timer);
  pendingSaves.delete(itemUid);
  pending.resolve(saved);
}

function cancelPendingSaves(): void {
  for (const itemUid of [...pendingSaves.keys()]) {
    settlePendingSave(itemUid, false);
  }
}

export async function openTransientRequestPanel(
  itemUid: string,
  itemName: string,
  collectionUid: string,
  collectionPath: string,
  /** Given when no item is stored yet: the webview then builds it. */
  create?: NewTransientRequest
): Promise<void> {
  // If panel already exists for this item, reveal it
  const existing = transientPanels.get(itemUid);
  if (existing) {
    try {
      existing.reveal(vscode.ViewColumn.One);
      return;
    } catch {
      transientPanels.delete(itemUid);
    }
  }

  // Reopened within the Undo grace period, the entry still holds the item; keep it.
  openTransients.set(itemUid, { ...openTransients.get(itemUid), collectionUid, collectionPath, name: itemName, create });

  await vscode.commands.executeCommand(
    'vscode.openWith',
    vscode.Uri.from({ scheme: 'bruno-transient', path: `/${itemUid}/${itemName}` }),
    TransientRequestEditorProvider.viewType,
    { viewColumn: vscode.ViewColumn.One, preview: false }
  );
}

function setupTransientPanel(
  context: vscode.ExtensionContext,
  panel: vscode.WebviewPanel,
  itemUid: string,
  open: OpenTransient,
  provider: TransientRequestEditorProvider
): void {
  const { name: itemName, collectionUid, collectionPath, create } = open;
  // Taken while the panel is alive: once it is disposed, reading `panel.webview` throws.
  const webview = panel.webview;

  webview.options = WebviewHelper.getWebviewOptions(context.extensionUri);
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'bruno-icon.png');

  transientPanels.set(itemUid, panel);
  webview.html = WebviewHelper.getHtmlForWebview(webview, context.extensionUri);
  stateManager.addWebview(webview);
  stateManager.setActiveEditorWebview(webview);

  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) {
      stateManager.setActiveEditorWebview(webview);
    }
  });

  panel.onDidDispose(() => {
    stateManager.removeWebview(webview);

    if (transientPanels.get(itemUid) !== panel) {
      return;
    }

    settlePendingSave(itemUid, false);

    // The panel is gone either way; only the item is kept for the restore.
    transientPanels.delete(itemUid);

    if (savedPanels.has(itemUid)) {
      savedPanels.delete(itemUid);
      openTransients.delete(itemUid);
      return;
    }

    const GRACE_MS = 10_000;

    // A progress notification, unlike a message, closes from code: it is gone once the
    // grace period ends, so no restore can be asked for after the item is dropped.
    // Its only button is VS Code's "Cancel", which restores the request.
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `"${itemName}" closed. Cancel to restore it.`,
        cancellable: true
      },
      (_progress, token) => new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          openTransients.delete(itemUid);
          resolve();
        }, GRACE_MS);

        token.onCancellationRequested(() => {
          clearTimeout(timer);
          vscode.commands.executeCommand('bruno.openTransientRequest', itemUid, itemName, collectionUid, collectionPath, create);
          resolve();
        });
      })
    );
  });

  const webviewSender = (channel: string, ...args: unknown[]) => {
    stateManager.sendTo(webview, channel, ...args);
  };

  let collectionLoaded = false;

  // Render the transient request as soon as the webview is ready. We send the
  // collection metadata + the transient item + the view type in a single
  // burst so the UI shows the request immediately. The full collection tree
  // (environments, siblings, watchers) is populated in the background so
  // scripts/vars eventually resolve, but the user does not wait for a full
  // scan to see the request pane.
  const loadCollection = async () => {
    if (collectionLoaded) return;
    collectionLoaded = true;

    // 1) Seed collection metadata and the transient item in Redux immediately.
    const loadedUid = await loadCollectionMetadata(collectionPath, webviewSender);
    const uid = loadedUid || collectionUid;

    const item = openTransients.get(itemUid)?.item;
    if (item) {
      // Reopened (Undo) with the item as it was: this webview's store takes it as is.
      stateManager.sendTo(webview, 'main:reopen-transient-request', {
        collectionUid,
        item
      });

      // 2) Flip the view as soon as the item is in Redux. ViewContainer will
      // render the request pane; any missing data (e.g. environments) fills
      // in progressively as the background scan completes.
      stateManager.sendTo(webview, 'main:set-view', {
        viewType: 'request',
        collectionUid,
        itemUid
      });
    } else if (create) {
      // Nothing stored yet: the webview builds the item from the collection it just
      // received (presets, format) and reports it back through transient:item-updated.
      stateManager.sendTo(webview, 'main:new-transient-request', {
        collectionUid,
        itemUid,
        name: itemName,
        ...create
      });
    }

    // 3) Stream the whole collection into THIS webview's store.
    try {
      // Register watcher if not already present.
      const nativePath = path.normalize(collectionPath);
      const posixPath = posixifyPath(collectionPath);
      if (!collectionWatcher.hasWatcher(nativePath) && !collectionWatcher.hasWatcher(posixPath)) {
        collectionWatcher.setupWatchersOnly(nativePath, uid);
      }
      await collectionWatcher.loadFullCollection(collectionPath, uid, webviewSender);
    } catch (error) {
      console.error('TransientRequestPanel: Error loading collection:', error);
    }
  };

  webview.onDidReceiveMessage(async (message: IpcMessage) => {
    const { type, channel, args, requestId } = message;

    if (type === 'invoke' && requestId) {
      setCurrentWebview(webview);

      try {
        let result: unknown;

        // No file to mark dirty, so the draft drives this document's dirty state.
        const dirtyPayload = channel === 'renderer:set-dirty-state'
          ? (args?.[0] as { itemUid?: string; isDirty?: boolean } | undefined)
          : undefined;

        if (dirtyPayload?.itemUid === itemUid) {
          if (dirtyPayload.isDirty) {
            provider.markDirty(itemUid);
          } else {
            await provider.markClean(itemUid);
          }
          result = { success: true };
        } else if (hasHandler(channel)) {
          result = await handleInvoke(channel, args || []);
        } else {
          result = null;
        }

        webview.postMessage({
          type: 'response',
          requestId,
          result
        });

        if (channel === 'renderer:ready') {
          clearCurrentWebview();
          await loadCollection();
          return;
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
        if (channel === 'open-external' && typeof args?.[0] === 'string') {
          vscode.env.openExternal(vscode.Uri.parse(args[0]));
        }
        if (channel === 'sidebar:open-collection-runner' && args?.[0] && typeof args[0] === 'object') {
          const { collectionPath, folderUid: fUid } = args[0] as { collectionPath?: string; folderUid?: string };
          if (collectionPath) {
            vscode.commands.executeCommand('bruno.runCollection', vscode.Uri.file(collectionPath), fUid);
          }
        }
        if (channel === 'sidebar:open-collection-settings' && args?.[0] && typeof args[0] === 'object') {
          const { collectionPath: cp } = args[0] as { collectionPath?: string };
          if (cp) {
            vscode.commands.executeCommand('bruno.openSettings', vscode.Uri.file(cp));
          }
        }
        if (channel === 'sidebar:open-collection-variables' && args?.[0] && typeof args[0] === 'object') {
          const { collectionPath: cp } = args[0] as { collectionPath?: string };
          if (cp) {
            vscode.commands.executeCommand('bruno.openVariables', vscode.Uri.file(cp));
          }
        }
        if (channel === 'sidebar:open-environment-settings' && args?.[0] && typeof args[0] === 'object') {
          const { collectionPath: cp } = args[0] as { collectionPath?: string };
          if (cp) {
            vscode.commands.executeCommand('bruno.openEnvironmentSettings', vscode.Uri.file(cp));
          }
        }
        if (channel === 'sidebar:open-global-environments') {
          vscode.commands.executeCommand('bruno.openGlobalEnvironments');
        }
        // Handle save transient request — args[0] is the serialized item data
        if (channel === 'transient:save-request' && args?.[0]) {
          await handleSaveRequest(panel, itemUid, provider, args[0] as Record<string, unknown>);
        }
        if (channel === 'transient:item-updated' && args?.[0]) {
          const { itemUid: updatedUid, item } = args[0] as { itemUid: string; item: Record<string, unknown> };
          const open = updatedUid && item ? openTransients.get(updatedUid) : undefined;
          if (open) {
            open.item = item;
          }
        }
        if (channel === 'transient:item-ready' && args?.[0]) {
          const { itemUid: readyItemUid, collectionUid: readyCollUid } = args[0] as { itemUid: string; collectionUid: string };
          if (readyItemUid && readyCollUid) {
            stateManager.sendTo(webview, 'main:set-view', {
              viewType: 'request',
              collectionUid: readyCollUid,
              itemUid: readyItemUid
            });
          }
        }
      } finally {
        clearCurrentWebview();
      }
    }
  });
}

export function closeTransientPanel(itemUid: string): void {
  const panel = transientPanels.get(itemUid);
  if (panel) {
    panel.dispose();
    transientPanels.delete(itemUid);
  }
}

let savePromptQueue: Promise<unknown> = Promise.resolve();

function queueSavePrompt<T>(prompt: () => Promise<T>): Promise<T> {
  const run = savePromptQueue.then(prompt);
  savePromptQueue = run.catch(() => {});
  return run;
}

// Handles transient:save-request, answering either a VS Code save (close prompt, Save All) or Bruno's own save.
async function handleSaveRequest(
  panel: vscode.WebviewPanel,
  itemUid: string,
  provider: TransientRequestEditorProvider,
  itemData: Record<string, unknown>
): Promise<void> {
  const pending = pendingSaves.get(itemUid);
  if (pending) {
    // Webview answered; don't time out the folder picker.
    clearTimeout(pending.timer);
  }

  // A later VS Code save may have replaced this entry; that one gets its own answer.
  const settle = (ok: boolean) => {
    if (pending && pendingSaves.get(itemUid) === pending) {
      settlePendingSave(itemUid, ok);
    }
  };

  try {
    await queueSavePrompt(async () => {
      if (transientPanels.get(itemUid) !== panel || (pending && pendingSaves.get(itemUid) !== pending)) {
        return;
      }

      if (pending) {
        panel.reveal(undefined, true);
      }
      const saved = await saveTransientRequest(panel, itemUid, itemData);

      // The panel may have closed during the write, and a restore within the grace period
      // reopens the same item uid: only the panel that still owns the item is the saved one,
      // and a disposed panel's view column cannot be read.
      const owned = transientPanels.get(itemUid) === panel;
      if (saved && owned) {
        savedPanels.add(itemUid);
      }
      const viewColumn = owned ? panel.viewColumn : undefined;

      if (pending) {
        let disposed = !owned;
        const disposeListener = panel.onDidDispose(() => { disposed = true; });
        settle(!!saved);
        if (!saved) {
          cancelPendingSaves();
        }
        if (saved) {
          // The close prompt closes the tab itself; swap in the saved file only if it stays open (Save All).
          await new Promise((resolve) => setTimeout(resolve, CLOSE_AFTER_SAVE_MS));
          if (!disposed) {
            await openSavedRequest(panel, saved, viewColumn);
          }
        }
        disposeListener.dispose();
        return;
      }

      if (saved) {
        if (owned) {
          // Clear the dot so closing the panel doesn't raise the save prompt.
          await provider.markClean(itemUid);
        }
        await openSavedRequest(owned ? panel : undefined, saved, viewColumn);
      }
    });
  } catch (error) {
    settle(false);
    throw error;
  }
}

async function openSavedRequest(
  panel: vscode.WebviewPanel | undefined,
  saved: { file: vscode.Uri; name: string },
  viewColumn: vscode.ViewColumn | undefined
): Promise<void> {
  await vscode.commands.executeCommand(
    'vscode.openWith',
    saved.file,
    'bruno.requestEditor',
    { viewColumn: viewColumn ?? vscode.ViewColumn.Active, preview: false }
  );
  panel?.dispose();

  vscode.window.showInformationMessage(`Request saved as "${saved.name}"`);
}

/**
 * Save a transient request to disk.
 * Asks the sidebar for a collection (the Scratch one it lives in is hidden), shows a
 * folder picker, asks for a name and writes the file. Returns the saved file, or
 * undefined if cancelled or failed.
 */
async function saveTransientRequest(
  panel: vscode.WebviewPanel,
  itemUid: string,
  itemData: Record<string, unknown>
): Promise<{ file: vscode.Uri; name: string } | undefined> {
  // Step 1: Pick a collection, a folder and a name
  const item = openTransients.get(itemUid)?.item;
  const defaultName = (item?.name as string) || 'Untitled';

  const target = await vscode.commands.executeCommand<CollectionRoot | undefined>(
    'bruno.sidebar.pickCollection',
    `Collection to save "${defaultName}" in`
  );

  if (!target) {
    return undefined;
  }

  const result = await showSaveRequestPicker(target.uri, defaultName, {
    title: `Save "${defaultName}" to ${basename(target.uri)}`,
    ignore: target.ignore
  });

  if (!result) return undefined;

  const { folder, name } = result;

  // Step 2: Write the file in the collection's format
  const { format } = target;
  const filename = `${name}.${format}`;
  const file = vscode.Uri.joinPath(folder, filename);

  if (await doesItExist(file)) {
    const overwrite = await vscode.window.showWarningMessage(
      `"${filename}" already exists in this folder. Overwrite?`,
      'Overwrite',
      'Cancel'
    );
    if (overwrite !== 'Overwrite') return undefined;
  }

  // The prompts stay up after the panel is closed; a request that is gone is not saved.
  if (transientPanels.get(itemUid) !== panel) {
    return undefined;
  }

  try {
    // A transient request starts at seq 0; saved, it takes its place after the folder's requests.
    const seq = await getNextSequenceNumber(folder, format);
    const { stringifyRequestViaWorker } = require('@usebruno/filestore');
    const content = await stringifyRequestViaWorker({ ...itemData, name, filename, seq }, { format });
    await writeText(file, content);

    // The request runtime keys items by fs path, as the rest of the collection loader does.
    const requestData = await parseRequest(content, { format });
    hydrateRequestWithUuid(requestData, file.fsPath);
    broadcastToAllWebviews('main:collection-tree-updated', 'addFile', {
      meta: {
        collectionUid: target.uid,
        pathname: posixifyPath(file.fsPath),
        name: filename
      },
      data: requestData
    });

    return { file, name };
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to save request: ${err.message}`);
    return undefined;
  }
}
