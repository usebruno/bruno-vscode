/**
 * Opens a WebviewPanel for a transient request: one not saved to disk, whose snapshot is kept
 * in workspace state so its panel is restored across a reload or restart.
 *
 * Unlike regular requests that open via the custom editor provider (requires a file on disk),
 * transient requests use a standalone WebviewPanel. The panel loads the same React app
 * and sends main:set-view to render the request from Redux state.
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import { WebviewHelper } from '../webview/helper';
import { writeCollectionConfig } from '../utils/collection-v2';
import { generateUidBasedOnHash } from '../utils/common';
import { uuid } from '../../utils/uuid';
import { showSaveRequestPicker } from '../utils/folder-picker';
import { posixifyPath } from '../utils/filesystem';
import { basename, doesItExist, getNextSequenceNumber, writeText } from '../utils/file';
import { parseRequest } from '../utils/parse';
import { hydrateRequestWithUuid } from '../utils/collection';
import type { NewTransientRequest } from '../../utils/collection';
import { findCollectionConfig, type CollectionRoot } from '../views/NativeSidebarViewProvider';
import { abandonRequestedSend, requestSend, runInvoke, triggerRequestedSend } from '../webview/host-requested-sends';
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

// Track open transient panels by item uid
const transientPanels = new Map<string, vscode.WebviewPanel>();

const TRANSIENT_VIEW_TYPE = 'bruno.transientRequest';

const savedPanels = new Set<string>();

/** An open transient request: what the extension knows at open, and the item once the webview reports it. */
interface OpenTransient {
  collectionUid: string;
  collectionPath: string;
  /** As given at open; `item.name` is the name as edited since. */
  name: string;
  /** The request as the webview last reported it; absent until it is built there. */
  item?: Record<string, unknown>;
}

// By item uid. An entry outlives its panel for the Undo grace period, so a reopen finds the item.
const openTransients = new Map<string, OpenTransient>();

/**
 * Transient requests by item uid, kept so their panels can be restored after a restart.
 * Entries for panels not yet revived are kept while a tab with their name is open.
 */
const STORAGE_KEY = 'bruno.transientRequests';

let storage: vscode.Memento | undefined;

function readStoredTransients(): Record<string, OpenTransient> {
  return storage?.get<Record<string, OpenTransient>>(STORAGE_KEY) ?? {};
}

/**
 * The item fields kept in storage: the request as written, not as sent. The sent request and
 * the response can hold secrets, so they are left out.
 */
const STORED_ITEM_FIELDS = ['uid', 'name', 'type', 'seq', 'request', 'settings', 'tags', 'examples', 'isTransient', 'filename', 'pathname'];

function pickStoredFields(item: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([key]) => STORED_ITEM_FIELDS.includes(key)));
}

function storeTransient(itemUid: string, open: OpenTransient): void {
  const stored: OpenTransient = { ...open };

  if (open.item) {
    // The draft is a copy of the whole item, response included.
    const draft = open.item.draft as Record<string, unknown> | null | undefined;
    stored.item = { ...pickStoredFields(open.item), draft: draft ? pickStoredFields(draft) : null };
  }

  void storage?.update(STORAGE_KEY, { ...readStoredTransients(), [itemUid]: stored });
}

function removeTransient(itemUid: string): void {
  const { [itemUid]: _forgotten, ...rest } = readStoredTransients();
  void storage?.update(STORAGE_KEY, rest);
}

function isTransientTab(tab: vscode.Tab): boolean {
  // VS Code prefixes the view type of a webview panel's tab input.
  return tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(TRANSIENT_VIEW_TYPE);
}

/**
 * Removes entries no tab can revive: tabs closed before they were shown, or before the
 * extension activated, never got a panel, so their dispose cleanup never ran. Such an entry is
 * not revived and no open tab has its name. An unrevived tab exposes only its view type, not
 * the item uid in its state, so the name is the only link to its entry.
 */
function removeUnrevivableTransients(): void {
  const openLabels = new Set(
    vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter(isTransientTab).map((tab) => tab.label)
  );
  const stored = readStoredTransients();
  const kept = Object.fromEntries(
    Object.entries(stored).filter(([itemUid, open]) => openTransients.has(itemUid) || openLabels.has(open.name))
  );

  if (Object.keys(kept).length !== Object.keys(stored).length) {
    void storage?.update(STORAGE_KEY, kept);
  }
}

function removeClosedUnrevivedTransients(e: vscode.TabChangeEvent): void {
  if (!e.closed.some(isTransientTab)) {
    return;
  }

  removeUnrevivableTransients();
}

/**
 * The next free "Untitled N" among the transient requests open in `collectionUid`. Stored ones
 * count too: after a restart, VS Code revives a hidden panel only once its tab is shown.
 */
function nextTransientName(collectionUid: string): string {
  let max = 0;
  const transients = { ...readStoredTransients(), ...Object.fromEntries(openTransients) };

  for (const open of Object.values(transients)) {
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
    context,
    uuid(),
    nextTransientName(scratch.uid),
    scratch.uid,
    scratch.path,
    create
  );
}

/** A collection to send an unsaved request in, in place of Scratch. */
export interface SendCollection {
  uid: string;
  path: string;
  /** The environment of it to send with; the one selected there is left as it is. */
  environment?: string;
}

export async function sendTransientRequest(
  context: vscode.ExtensionContext,
  create: NewTransientRequest,
  token: vscode.CancellationToken,
  collection?: SendCollection
): Promise<Record<string, unknown>> {
  const target = collection ?? await ensureScratchCollection(context);
  const itemUid = uuid();

  return requestSend(
    itemUid,
    collection?.environment,
    token,
    () => {
      return openTransientRequestPanel(
        context,
        itemUid,
        nextTransientName(target.uid),
        target.uid,
        target.path,
        create
      );
    }
  );
}

export async function openTransientRequestPanel(
  context: vscode.ExtensionContext,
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

  // Reopened within the Undo grace period, the entry still holds the item; keep it, and store
  // it again, as closing the panel forgot it.
  const open: OpenTransient = { ...openTransients.get(itemUid), collectionUid, collectionPath, name: itemName };
  openTransients.set(itemUid, open);
  if (open.item) {
    storeTransient(itemUid, open);
  }

  const panel = vscode.window.createWebviewPanel(
    TRANSIENT_VIEW_TYPE,
    itemName,
    vscode.ViewColumn.One,
    {
      ...WebviewHelper.getWebviewOptions(context.extensionUri),
      retainContextWhenHidden: true
    }
  );

  setupTransientPanel(context, panel, itemUid, itemName, collectionUid, collectionPath, create);
}

/** Restores transient request panels after a restart. */
export function registerTransientRequestSerializer(context: vscode.ExtensionContext): vscode.Disposable {
  storage = context.workspaceState;
  // Tabs closed while the extension was inactive, or not restored at all, left their entries.
  removeUnrevivableTransients();

  const tabListener = vscode.window.tabGroups.onDidChangeTabs(removeClosedUnrevivedTransients);
  const serializer = vscode.window.registerWebviewPanelSerializer(TRANSIENT_VIEW_TYPE, {
    async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
      const itemUid = state && typeof state === 'object' && 'transientItemUid' in state ? state.transientItemUid : undefined;
      const stored = typeof itemUid === 'string' ? readStoredTransients()[itemUid] : undefined;

      // Nothing stored: the request was saved or closed before the restart.
      if (typeof itemUid !== 'string' || !stored?.item || transientPanels.has(itemUid)) {
        panel.dispose();

        return;
      }

      // The tab can be closed while the collection is checked, before setupTransientPanel listens.
      let disposed = false;
      const disposeListener = panel.onDidDispose(() => {
        disposed = true;
      });
      // A collection moved or deleted since cannot be loaded, and the request would render broken.
      const collectionConfig = await findCollectionConfig(vscode.Uri.file(stored.collectionPath));
      disposeListener.dispose();

      // Closing the tab already dropped its stored entry, and the panel can no longer be set up.
      if (disposed) {
        return;
      }

      if (!collectionConfig) {
        removeTransient(itemUid);
        panel.dispose();
        void vscode.window.showWarningMessage(
          `"${stored.name}" could not be restored: its collection is no longer at ${stored.collectionPath}.`
        );

        return;
      }

      // Opened again while the collection was being checked.
      if (transientPanels.has(itemUid)) {
        panel.dispose();

        return;
      }

      openTransients.set(itemUid, stored);
      panel.webview.options = WebviewHelper.getWebviewOptions(context.extensionUri);
      setupTransientPanel(context, panel, itemUid, stored.name, stored.collectionUid, stored.collectionPath);
    }
  });

  return vscode.Disposable.from(tabListener, serializer);
}

function setupTransientPanel(
  context: vscode.ExtensionContext,
  panel: vscode.WebviewPanel,
  itemUid: string,
  itemName: string,
  collectionUid: string,
  collectionPath: string,
  create?: NewTransientRequest
): void {
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'bruno-icon.png');

  transientPanels.set(itemUid, panel);
  // Taken while the panel is alive: once it is disposed, reading `panel.webview` throws.
  const webview = panel.webview;
  webview.html = WebviewHelper.getHtmlForWebview(webview, context.extensionUri);
  stateManager.addWebview(webview);
  stateManager.setActiveEditorWebview(webview);

  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) {
      stateManager.setActiveEditorWebview(webview);
    }
  });

  panel.onDidDispose(() => {
    // The panel is gone either way; only the item is kept for the restore, and in memory only,
    // so a reload during the grace period cannot leave it stored for good.
    stateManager.removeWebview(webview);
    transientPanels.delete(itemUid);
    removeTransient(itemUid);
    abandonRequestedSend(itemUid);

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

  // A request the host asks the webview to send goes out once it is built and its whole collection is in the webview's
  // store, so that it is sent with the collection's environments, auth, headers and scripts.
  let isItemReady = false;
  let isCollectionStreamed = false;
  const sendIfRequested = () => {
    if (isItemReady && isCollectionStreamed) {
      triggerRequestedSend(webview, { collectionUid, collectionPath, itemUid });
    }
  };

  // Render the transient request as soon as the webview is ready. We send the
  // collection metadata + the transient item + the view type in a single
  // burst so the UI shows the request immediately. The full collection tree
  // (environments, siblings, watchers) is populated in the background so
  // scripts/vars eventually resolve, but the user does not wait for a full
  // scan to see the request pane.
  const loadCollection = async () => {
    if (collectionLoaded) return;
    collectionLoaded = true;

    // Kept by VS Code for the serializer; sent first, so a reload mid-load still has it.
    stateManager.sendTo(webview, 'main:set-webview-state', { transientItemUid: itemUid });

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

    isCollectionStreamed = true;
    sendIfRequested();
  };

  webview.onDidReceiveMessage(async (message: IpcMessage) => {
    const { type, channel, args, requestId } = message;

    if (type === 'invoke' && requestId) {
      setCurrentWebview(webview);

      try {
        let result: unknown;

        if (hasHandler(channel)) {
          result = await runInvoke(channel, args || [], () => handleInvoke(channel, args || []));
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
          await saveTransientRequest(panel, itemUid, args[0] as Record<string, unknown>);
        }
        if (channel === 'transient:item-updated' && args?.[0]) {
          const { itemUid: updatedUid, item } = args[0] as { itemUid: string; item: Record<string, unknown> };
          const open = updatedUid && item ? openTransients.get(updatedUid) : undefined;
          if (open) {
            open.item = item;
            storeTransient(updatedUid, open);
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

            isItemReady = true;
            sendIfRequested();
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

/**
 * Save a transient request to disk.
 * Asks the sidebar for a collection (the Scratch one it lives in is hidden), shows a
 * folder picker, asks for a name, writes the file, closes the panel, and opens the
 * saved file in the regular editor.
 */
async function saveTransientRequest(
  panel: vscode.WebviewPanel,
  itemUid: string,
  itemData: Record<string, unknown>
): Promise<void> {
  // Step 1: Pick a collection, a folder and a name
  const item = openTransients.get(itemUid)?.item;
  const defaultName = (item?.name as string) || 'Untitled';

  const target = await vscode.commands.executeCommand<CollectionRoot | undefined>(
    'bruno.sidebar.pickCollection',
    'Collection to save the request in'
  );

  if (!target) {
    return;
  }

  const result = await showSaveRequestPicker(target.uri, defaultName, {
    title: `Save request to ${basename(target.uri)}`,
    ignore: target.ignore
  });

  if (!result) return;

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
    if (overwrite !== 'Overwrite') return;
  }

  // The prompts stay up after the panel is closed; a request that is gone is not saved.
  if (transientPanels.get(itemUid) !== panel) {
    return
  };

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

    // The panel may have closed during the write, and a restore within the grace period
    // reopens the same item uid: only the panel that still owns the item is the saved one,
    // and a disposed panel's view column cannot be read.
    const owned = transientPanels.get(itemUid) === panel;
    if (owned) {
      savedPanels.add(itemUid);
    }

    const viewColumn = owned ? panel.viewColumn ?? vscode.ViewColumn.Active : vscode.ViewColumn.Active;
    await vscode.commands.executeCommand(
      'vscode.openWith',
      file,
      'bruno.requestEditor',
      { viewColumn, preview: false }
    );

    if (owned) {
      panel.dispose();
    }

    vscode.window.showInformationMessage(`Request saved as "${name}"`);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to save request: ${err.message}`);
  }
}
