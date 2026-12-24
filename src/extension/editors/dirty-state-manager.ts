import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { registerHandler } from '../ipc/handlers';
import { stateManager } from '../webview/state-manager';
import { setUnsavedRoot, clearUnsavedRootForFile } from '../store/unsaved-roots';
import { DIRTY_MARKER, dirtyMarkerOffsets, stripDirtyMarker } from '../utils/dirty-marker';
import { basename, readText } from '../utils/file';
import { hasRequestExtension } from '../utils/filesystem';
import type { FolderRoot } from '@bruno-types';

interface DirtyDocument {
  filePath: string;
  document: vscode.TextDocument;
  itemUid: string;
  collectionUid: string;
  itemType: 'request' | 'folder' | 'collection';
}

// Track dirty documents by their normalized file path
const dirtyDocuments = new Map<string, DirtyDocument>();

// Track registered documents (normalized file path -> TextDocument)
const registeredDocuments = new Map<string, vscode.TextDocument>();

// Webview per registered document
const registeredWebviews = new Map<string, vscode.Webview>();

// Track files currently being written to prevent re-entrant writes
const filesBeingWritten = new Set<string>();

// VS Code saves waiting for the webview's serialized draft
const pendingVSCodeSaves = new Map<string, (content: string) => void>();

// Can't exceed VS Code's 1.5s will-save limit: past it our edits are dropped
const DRAFT_SAVE_TIMEOUT_MS = 1000;

const draftsLeftUnsaved = new Set<string>();

// Bruno saves waiting for the webview to clear its draft
const draftClearWaiters = new Map<string, () => void>();

// How long to wait for Bruno's own save to clear the draft
const DRAFT_CLEAR_TIMEOUT_MS = 5000;

/** The scheme of the read-only documents that show a file as its editor opened it and as it is on disk now. */
const DISK_CHANGE_SCHEME = 'bruno-disk-change';

// By URI: the text of each such document.
const diskChangeTexts = new Map<string, string>();
const diskChangeTextsChanged = new vscode.EventEmitter<vscode.Uri>();

// The disk text each open editor's user was last told about, so one change raises one notice,
// and the number of the notice still up for each editor. A toast that times out stays up
// unanswered, so a notice is forgotten once the change it is about is settled.
const noticedDiskChanges = new Map<string, string>();
const openDiskChangeNotices = new Map<string, number>();
let lastDiskChangeNotice = 0;

// Saves of a file that changed on disk under unsaved edits, waiting on the user's answer.
// A second save of the same file shares the answer instead of asking again or going ahead.
const diskChangeAnswers = new Map<string, Promise<boolean>>();

const hasSameText = (a: string, b: string): boolean => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

function normalizePath(filePath: string): string {
  // Use path.normalize and convert to lowercase on case-insensitive systems
  const normalized = path.normalize(filePath);
  // On macOS and Windows, file systems are case-insensitive by default
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return normalized.toLowerCase();
  }
  return normalized;
}

export function registerDocument(document: vscode.TextDocument, webview?: vscode.Webview): void {
  const normalizedPath = normalizePath(document.uri.fsPath);
  registeredDocuments.set(normalizedPath, document);
  if (webview) {
    registeredWebviews.set(normalizedPath, webview);
  }
}

export function unregisterDocument(filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  registeredDocuments.delete(normalizedPath);
  registeredWebviews.delete(normalizedPath);
  dirtyDocuments.delete(normalizedPath);
  noticedDiskChanges.delete(normalizedPath);
  openDiskChangeNotices.delete(normalizedPath);
  clearUnsavedRootForFile(filePath);
}

export function getRegisteredDocument(filePath: string): vscode.TextDocument | undefined {
  return registeredDocuments.get(normalizePath(filePath));
}

export function isDocumentRegistered(filePath: string): boolean {
  return registeredDocuments.has(normalizePath(filePath));
}

async function markDocumentDirty(
  filePath: string,
  itemUid: string,
  collectionUid: string,
  itemType: 'request' | 'folder' | 'collection'
): Promise<void> {
  const normalizedPath = normalizePath(filePath);

  console.log('[DirtyStateManager] markDocumentDirty called:', {
    filePath,
    normalizedPath,
    itemType,
    registeredPaths: Array.from(registeredDocuments.keys())
  });

  if (pendingVSCodeSaves.has(normalizedPath)) {
    draftsLeftUnsaved.add(normalizedPath);
  }

  const existing = dirtyDocuments.get(normalizedPath);
  if (existing) {
    existing.itemUid = itemUid;
    existing.collectionUid = collectionUid;
    existing.itemType = itemType;
  }

  let document = registeredDocuments.get(normalizedPath);

  if (!document) {
    console.log('[DirtyStateManager] Document not in registered list, opening...');
    try {
      const uri = vscode.Uri.file(filePath);
      document = await vscode.workspace.openTextDocument(uri);
      registeredDocuments.set(normalizedPath, document);
    } catch (error) {
      console.warn('[DirtyStateManager] Could not open document:', filePath, error);
      return;
    }
  }

  dirtyDocuments.set(normalizedPath, {
    filePath: normalizedPath,
    document,
    itemUid,
    collectionUid,
    itemType
  });

  // Checked against the document rather than the map above: a save strips the marker while the
  // draft is still unsaved, so an already tracked document can need it back.
  if (document.getText().endsWith(DIRTY_MARKER)) {
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  edit.insert(document.uri, document.lineAt(document.lineCount - 1).range.end, DIRTY_MARKER);
  const success = await vscode.workspace.applyEdit(edit);
  if (!success) {
    console.error('[DirtyStateManager] Failed to apply workspace edit for dirty marker');
  }
}

async function markDocumentClean(filePath: string): Promise<void> {
  const normalizedPath = normalizePath(filePath);

  dirtyDocuments.delete(normalizedPath);

  const onDraftCleared = draftClearWaiters.get(normalizedPath);
  if (onDraftCleared) {
    onDraftCleared();
  }

  // Discarding a draft clears the state without a write, which used to leave the marker behind.
  const document = registeredDocuments.get(normalizedPath);
  if (document) {
    await removeDirtyMarker(document);
  }
}

function dirtyMarkerRanges(document: vscode.TextDocument): vscode.Range[] {
  return dirtyMarkerOffsets(document.getText()).map(
    (offset) => new vscode.Range(document.positionAt(offset), document.positionAt(offset + DIRTY_MARKER.length))
  );
}

async function removeDirtyMarker(document: vscode.TextDocument): Promise<void> {
  const ranges = dirtyMarkerRanges(document);
  if (!ranges.length) return;

  const edit = new vscode.WorkspaceEdit();
  ranges.forEach((range) => edit.delete(document.uri, range));
  await vscode.workspace.applyEdit(edit);

  // A forward edit does not reset VS Code's dirty flag even though the content now matches disk,
  // so the tab would keep a phantom unsaved dot and prompt on close. The save writes the same bytes.
  await document.save();
}

/**
 * Write content to a file, using VS Code's document API if the file is open in an editor.
 * This prevents conflicts between direct file writes and VS Code's document model.
 *
 * @param filePath - The path to write to
 * @param content - The content to write
 * @param options - Optional encoding options
 * @returns Promise that resolves when write is complete
 */
export async function writeFileViaVSCode(
  filePath: string,
  content: string,
  _options?: { encoding?: BufferEncoding }
): Promise<void> {
  const normalizedPath = normalizePath(filePath);

  // A VS Code save is waiting for this content
  const pendingSave = pendingVSCodeSaves.get(normalizedPath);
  if (pendingSave) {
    const draft = stripDirtyMarker(content);
    let listener: vscode.Disposable | undefined;
    const saved = await waitWithTimeout<boolean>(DRAFT_CLEAR_TIMEOUT_MS, (done) => {
      listener = vscode.workspace.onDidSaveTextDocument((doc) => normalizePath(doc.uri.fsPath) === normalizedPath && done(hasSameText(doc.getText(), draft)));
      pendingSave(draft);
    });
    listener?.dispose();
    if (!saved) {
      throw new Error('Failed to save request');
    }

    return;
  }

  const openDocument = registeredDocuments.get(normalizedPath);
  if (openDocument && !(await mayOverwriteDisk(openDocument, normalizedPath))) {
    throw new Error(`Not saved: "${basename(openDocument.uri)}" changed on disk`);
  }

  // Prevent re-entrant writes
  if (filesBeingWritten.has(normalizedPath)) {
    console.warn('[DirtyStateManager] Skipping re-entrant write for:', filePath);
    return;
  }

  filesBeingWritten.add(normalizedPath);

  try {
    const document = registeredDocuments.get(normalizedPath);

    if (document) {
      // Document is open in VS Code - update via workspace edit
      const currentContent = document.getText();

      const cleanContent = stripDirtyMarker(content);
      const currentClean = stripDirtyMarker(currentContent);

      if (currentClean !== cleanContent) {
        const edit = new vscode.WorkspaceEdit();
        const fullRange = new vscode.Range(
          document.positionAt(0),
          document.positionAt(currentContent.length)
        );
        edit.replace(document.uri, fullRange, cleanContent);

        const success = await vscode.workspace.applyEdit(edit);
        if (!success) {
          throw new Error('Failed to apply workspace edit');
        }
      }

      const saved = await document.save();
      if (!saved) {
        // If save failed, try direct write as fallback
        console.warn('[DirtyStateManager] VS Code save failed, falling back to direct write');
        await writeFileDirect(filePath, cleanContent);
      }
    } else {
      // Document is not open - write directly to disk
      await writeFileDirect(filePath, content);
    }
  } finally {
    filesBeingWritten.delete(normalizedPath);
  }
}

function mayOverwriteDisk(document: vscode.TextDocument, normalizedPath: string): Promise<boolean> {
  let answer = diskChangeAnswers.get(normalizedPath);
  if (!answer) {
    answer = resolveDiskChange(document, normalizedPath).finally(() => diskChangeAnswers.delete(normalizedPath));
    diskChangeAnswers.set(normalizedPath, answer);
  }

  return answer;
}

/**
 * False when the file changed on disk while the document held unsaved edits and the user keeps
 * the disk's version. When they overwrite it, the document is first reverted to the disk's
 * version: VS Code refuses to save a document that is older than its file.
 */
async function resolveDiskChange(document: vscode.TextDocument, normalizedPath: string): Promise<boolean> {
  const OVERWRITE = 'Overwrite';

  if ((await readDiskChange(document)) === undefined) {
    return true;
  }

  const choice = await vscode.window.showWarningMessage(
    `"${basename(document.uri)}" changed on disk after you started editing it.`,
    { modal: true, detail: 'Saving overwrites that change with your edits.' },
    OVERWRITE
  );
  // The prompt outlives the editor: nothing is written for one closed meanwhile.
  if (choice !== OVERWRITE || registeredDocuments.get(normalizedPath) !== document) {
    return false;
  }

  // Revert acts on the active editor, so the request's own editor is brought to the front first.
  await showRequestEditor(document.uri);
  await vscode.commands.executeCommand('workbench.action.files.revert');

  return true;
}

/** Brings the file's Bruno editor to the front, opening it when it is closed. */
async function showRequestEditor(uri: vscode.Uri): Promise<void> {
  // Without the column of the group that has it, VS Code opens a second editor in the active group.
  const group = vscode.window.tabGroups.all.find(({ tabs }) =>
    tabs.some(({ input }) => input instanceof vscode.TabInputCustom && input.uri.toString() === uri.toString())
  );

  await vscode.commands.executeCommand('vscode.openWith', uri, 'bruno.requestEditor', group?.viewColumn);
}

/** The file's text when it changed on disk under the document's unsaved edits; undefined when it did not. */
async function readDiskChange(document: vscode.TextDocument): Promise<string | undefined> {
  // A document without unsaved edits follows the disk by itself, so only a dirty one can be behind it.
  if (!document.isDirty) {
    return undefined;
  }

  // The dirty marker is the document's only unsaved edit, so without it the text is the file as last read.
  const diskText = await readText(document.uri).catch(() => undefined);

  return diskText === undefined || hasSameText(diskText, stripDirtyMarker(document.getText()))
    ? undefined
    : diskText;
}

/**
 * Called when a file changed on disk. When its Bruno editor holds unsaved edits, the editor keeps
 * showing them, so the user is told, and can look at what changed or drop their edits for it.
 */
export async function noticeDiskChange(filePath: string): Promise<void> {
  const normalizedPath = normalizePath(filePath);
  const document = registeredDocuments.get(normalizedPath);
  const diskChange = document && registeredWebviews.has(normalizedPath)
    ? await readDiskChange(document)
    : undefined;

  if (!document || diskChange === undefined) {
    noticedDiskChanges.delete(normalizedPath);
    openDiskChangeNotices.delete(normalizedPath);

    return;
  }

  const isAlreadyNoticed = noticedDiskChanges.get(normalizedPath) === diskChange;
  // Recorded even when no notice follows so that a change while a notice is open is not missed
  noticedDiskChanges.set(normalizedPath, diskChange);
  if (isAlreadyNoticed || openDiskChangeNotices.has(normalizedPath)) {
    return;
  }

  const notice = ++lastDiskChangeNotice;
  openDiskChangeNotices.set(normalizedPath, notice);
  try {
    await askAboutDiskChange(document, normalizedPath, notice);
  } finally {
    if (openDiskChangeNotices.get(normalizedPath) === notice) {
      openDiskChangeNotices.delete(normalizedPath);
    }
  }
}

/** Shows the notice. Dismissing it keeps the edits; after a look at the changes it comes back, so they can still be dropped. */
async function askAboutDiskChange(document: vscode.TextDocument, normalizedPath: string, notice: number): Promise<void> {
  const DISCARD_EDITS = 'Discard My Edits';

  const choice = await vscode.window.showWarningMessage(
    `"${basename(document.uri)}" changed on disk while it has unsaved edits in Bruno. Saving will ask before it overwrites that change.`,
    'Show Changes',
    DISCARD_EDITS
  );

  // A notice forgotten meanwhile is about a change already settled: its buttons do nothing.
  const diskText = choice && openDiskChangeNotices.get(normalizedPath) === notice && registeredDocuments.get(normalizedPath) === document
    ? await readDiskChange(document)
    : undefined;

  if (diskText === undefined) {
    return;
  }

  if (choice === DISCARD_EDITS) {
    // The edits live in the editor's webview, so the editor goes with them and is opened again on the disk's version. 
    await showRequestEditor(document.uri);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await showRequestEditor(document.uri);

    return;
  }

  await showDiskChanges(document, diskText);
  // The notice is shown again after the user closes the diff, so they can still discard their edits.
  await askAboutDiskChange(document, normalizedPath, notice);
}

/** Opens a diff of the file as its editor opened it against the file on disk now. The edits themselves are in the editor. */
async function showDiskChanges(document: vscode.TextDocument, diskText: string): Promise<void> {
  // A path of their own keeps these documents apart from the file's, which the handlers here go by.
  const opened = vscode.Uri.from({ scheme: DISK_CHANGE_SCHEME, path: `/opened${document.uri.path}` });
  const onDisk = vscode.Uri.from({ scheme: DISK_CHANGE_SCHEME, path: `/disk${document.uri.path}` });

  diskChangeTexts.set(opened.toString(), stripDirtyMarker(document.getText()));
  diskChangeTexts.set(onDisk.toString(), diskText);
  diskChangeTextsChanged.fire(opened);
  diskChangeTextsChanged.fire(onDisk);

  await vscode.commands.executeCommand('vscode.diff', opened, onDisk, `${basename(document.uri)}: as opened ↔ on disk`);
}

/**
 * Direct file write (fallback when document is not open)
 */
async function writeFileDirect(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  await fs.promises.writeFile(filePath, content, 'utf8');
}

/**
 * Sync a document's content with what's on disk.
 * Used after external writes to update VS Code's document model.
 */
export async function syncDocumentWithDisk(filePath: string): Promise<void> {
  const normalizedPath = normalizePath(filePath);
  const document = registeredDocuments.get(normalizedPath);

  if (!document) return;

  try {
    if (!fs.existsSync(filePath)) return;

    const diskContent = fs.readFileSync(filePath, 'utf8');
    const currentContent = document.getText();
    const currentClean = stripDirtyMarker(currentContent);

    if (currentClean !== diskContent) {
      const edit = new vscode.WorkspaceEdit();
      const fullRange = new vscode.Range(
        document.positionAt(0),
        document.positionAt(currentContent.length)
      );
      edit.replace(document.uri, fullRange, diskContent);
      await vscode.workspace.applyEdit(edit);
    }

    // Clear dirty state by reverting
    // Only do this if the document is not in our dirty list
    if (!dirtyDocuments.has(normalizedPath)) {
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
  } catch (error) {
    console.warn('[DirtyStateManager] Could not sync document with disk:', error);
  }
}

/**
 * Get dirty state for a document
 */
export function isDirty(filePath: string): boolean {
  return dirtyDocuments.has(normalizePath(filePath));
}

/**
 * Get dirty document info
 */
export function getDirtyDocument(filePath: string): DirtyDocument | undefined {
  return dirtyDocuments.get(normalizePath(filePath));
}

export function getAllDirtyDocuments(): DirtyDocument[] {
  return Array.from(dirtyDocuments.values());
}

export function triggerSave(_filePath: string): boolean {
  // which dispatches the appropriate save action via IPC.
  return false;
}

export function registerDirtyStateHandlers(): void {
  // Handler for webview notifying about dirty state changes
  registerHandler('renderer:set-dirty-state', async (args: unknown[]) => {
    const [payload] = args as [{
      filePath: string;
      itemUid: string;
      collectionUid: string;
      itemType: 'request' | 'folder' | 'collection';
      isDirty: boolean;
      root?: FolderRoot;
    }];

    if (!payload) {
      console.error('[DirtyStateManager] No payload received!');
      return { success: false, error: 'No payload' };
    }

    if (payload.isDirty) {
      if (payload.root && payload.itemType !== 'request') {
        setUnsavedRoot(payload.itemType, payload.filePath, payload.root);
      }
      await markDocumentDirty(
        payload.filePath,
        payload.itemUid,
        payload.collectionUid,
        payload.itemType
      );
    } else {
      clearUnsavedRootForFile(payload.filePath);
      await markDocumentClean(payload.filePath);
    }

    return { success: true };
  });

  // Handler for webview querying dirty state
  registerHandler('renderer:get-dirty-state', async (args: unknown[]) => {
    const [filePath] = args as [string];
    return { isDirty: isDirty(filePath) };
  });

  // Handler for VS Code-aware file writes
  registerHandler('renderer:write-file-vscode', async (args: unknown[]) => {
    const [filePath, content] = args as [string, string];

    try {
      await writeFileViaVSCode(filePath, content);
      return { success: true };
    } catch (error) {
      console.error('[DirtyStateManager] Error writing file:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  });

  // Handler to sync document with disk after external write
  registerHandler('renderer:sync-document', async (args: unknown[]) => {
    const [filePath] = args as [string];

    try {
      await syncDocumentWithDisk(filePath);
      return { success: true };
    } catch (error) {
      console.error('[DirtyStateManager] Error syncing document:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  });
}

// Resolves with the value passed to `done`, or undefined once the timeout passes
function waitWithTimeout<T>(timeoutMs: number, start: (done: (value: T) => void) => void): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    start((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

// Runs the webview's own save and resolves true once its draft is cleared
export async function saveDraft(filePath: string): Promise<boolean> {
  const normalizedPath = normalizePath(filePath);
  const webview = registeredWebviews.get(normalizedPath);
  if (webview) {
    await waitWithTimeout<void>(DRAFT_CLEAR_TIMEOUT_MS, (done) => {
      draftClearWaiters.set(normalizedPath, done);
      stateManager.sendTo(webview, 'main:trigger-save');
    });
    draftClearWaiters.delete(normalizedPath);
  }
  return !dirtyDocuments.has(normalizedPath);
}

function isOpenInActiveTextEditor(normalizedPath: string): boolean {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputText && normalizePath(input.uri.fsPath) === normalizedPath;
}

// Edits that replace the document with the webview's saved draft, or only strip the marker on timeout
async function draftSaveEdits(
  document: vscode.TextDocument,
  normalizedPath: string,
  webview: vscode.Webview
): Promise<vscode.TextEdit[]> {
  const content = await waitWithTimeout<string>(DRAFT_SAVE_TIMEOUT_MS, (done) => {
    pendingVSCodeSaves.set(normalizedPath, done);
    stateManager.sendTo(webview, 'main:trigger-save');
  });
  pendingVSCodeSaves.delete(normalizedPath);

  if (content === undefined) {
    draftsLeftUnsaved.add(normalizedPath);
    return dirtyMarkerRanges(document).map((range) => vscode.TextEdit.delete(range));
  }
  const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
  return [vscode.TextEdit.replace(fullRange, content)];
}

/**
 * Keeps our registered document references current, and strips the dirty marker from any save
 * VS Code starts on its own.
 */
export function registerSaveHandler(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    diskChangeTextsChanged,
    vscode.workspace.registerTextDocumentContentProvider(DISK_CHANGE_SCHEME, {
      onDidChange: diskChangeTextsChanged.event,
      provideTextDocumentContent: (uri) => diskChangeTexts.get(uri.toString()) ?? ''
    }),
    vscode.workspace.onDidCloseTextDocument(({ uri }) => {
      if (uri.scheme === DISK_CHANGE_SCHEME) {
        diskChangeTexts.delete(uri.toString());
      }
    })
  );

  // Drop a document once VS Code closes it
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((document) => {
      const normalizedPath = normalizePath(document.uri.fsPath);
      if (registeredDocuments.get(normalizedPath) === document) {
        registeredDocuments.delete(normalizedPath);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const filePath = event.document.uri.fsPath;

      if (!hasRequestExtension(filePath)) {
        return;
      }

      const normalizedPath = normalizePath(filePath);
      if (registeredDocuments.has(normalizedPath)) {
        registeredDocuments.set(normalizedPath, event.document);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (document) => {
      const normalizedPath = normalizePath(document.uri.fsPath);
      const dirty = dirtyDocuments.get(normalizedPath);
      if (!draftsLeftUnsaved.delete(normalizedPath) || !dirty) {
        return;
      }
      await markDocumentDirty(document.uri.fsPath, dirty.itemUid, dirty.collectionUid, dirty.itemType);

      if (!registeredWebviews.has(normalizedPath)) {
        await removeDirtyMarker(document);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onWillSaveTextDocument((event) => {
      if (!hasRequestExtension(event.document.uri.fsPath)) {
        return;
      }

      // Write the webview's draft, not the stale document
      const normalizedPath = normalizePath(event.document.uri.fsPath);
      const webview = registeredWebviews.get(normalizedPath);
      if (
        webview
        && dirtyDocuments.has(normalizedPath)
        && !filesBeingWritten.has(normalizedPath)
        && event.reason === vscode.TextDocumentSaveReason.Manual
        && !isOpenInActiveTextEditor(normalizedPath)
      ) {
        event.waitUntil(draftSaveEdits(event.document, normalizedPath, webview));
        return;
      }

      const ranges = dirtyMarkerRanges(event.document);
      if (ranges.length) {
        event.waitUntil(Promise.resolve(ranges.map((range) => vscode.TextEdit.delete(range))));
      }
    })
  );
}
