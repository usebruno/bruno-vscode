import * as vscode from 'vscode';
import type {
  GrpcRequest,
  HttpItemSettings,
  HttpRequest,
  HttpRequestBody,
  HttpRequestParam,
  ItemType,
  KeyValue,
  WebSocketRequest
} from '@bruno-types';
import { stringifyCollection, stringifyFolder, stringifyRequest } from '@usebruno/filestore';

import { getRequestFromCurlCommand, isCurlCommand, normalizeCurlCommand } from '../../utils/curl';
import { DEFAULT_GITIGNORE } from '../utils/constants';
import type { CollectionFormat, NewTransientRequest, RequestKind } from '../../utils/collection';
import { defaultBrunoConfig, defaultCollectionRoot, defaultFolderRoot } from '../../utils/collection';
import { sanitizeName, validateName } from '../../utils/regex';
import { parseParamsFromUrl } from '../../utils/url';

import collectionWatcher from '../app/collection-watcher';
import { BrunoEditorProvider } from '../editors/bruno-editor-provider';
import { broadcastToAllWebviews } from '../ipc/handlers';

import { openRunnerPanel } from '../panels/runner-panel';
import { openScratchRequest } from '../panels/transient-request-panel';

import LastOpenedCollections from '../store/last-opened-collections';
import logsStore from '../store/logs';
import type { OpenedCollections } from '../store/opened-collections';

import { writeCollectionConfig } from '../utils/collection-v2';
import { stringifyJson } from '../utils/common';
import { uuid } from '../../utils/uuid';
import { showFeedback } from '../utils/feedback';
import { closeBrunoEditorsUnder, closeTabsUnder, moveWithEditors, writeThroughEditor } from '../utils/editor';
import { basename, moveToTrash, dirname, doesItExist, getNextSequenceNumber, isInside, isSameDir, readText, writeText } from '../utils/file';
import { posixifyPath } from '../utils/filesystem';
import type { ImportFile } from '../utils/import';
import { convertToBruno, getImportedCollectionName, isUnbundledCollectionRoot, readImportFile, writeCollection, IMPORT_SOURCE_LABELS } from '../utils/import';
import { readCollectionZip, writeCollectionZip, type CollectionZip } from '../utils/import-zip';
import { parseCollection, parseFolder, parseRequest } from '../utils/parse';
import { isMovable, shiftItem } from '../utils/reorder';

import { Entity, NativeSidebarViewProvider, CollectionRoot, findCollectionConfig } from '../views/NativeSidebarViewProvider';

/**
 * Commands behind the native sidebar tree's context menu, title bar and keybindings.
 *
 * Every file operation goes through vscode.workspace.fs so the commands work on
 * any URI scheme the tree can show, and so the provider's own file watchers pick
 * up the change; handlers never refresh the tree by hand.
 */

/** Context key that gates the Paste menu entry. */
const HAS_COPIED_ITEM_KEY = 'bruno.sidebar.hasCopiedItem';

/**
 * Bruno names request files after the request, e.g. "Get Users.bru". The
 * display name itself lives inside the file and may hold anything, so
 * characters a file name cannot carry (like "/" in "user/:id") are swapped out here
 */
function getRequestFileUri(dir: vscode.Uri, name: string, format: CollectionFormat): vscode.Uri {
  return vscode.Uri.joinPath(dir, `${sanitizeName(name.trim())}.${format}`);
}

/** "name", "name copy", "name copy 2", ... until the path is free. */
async function getUniqueUri(dir: vscode.Uri, name: string, ext: string): Promise<vscode.Uri> {
  let candidate = vscode.Uri.joinPath(dir, `${name}${ext}`);
  for (let n = 1; await doesItExist(candidate); n++) {
    candidate = vscode.Uri.joinPath(dir, `${name} copy${n > 1 ? ` ${n}` : ''}${ext}`);
  }
  return candidate;
}

/** The name is free text; only the file name derived from it has to be valid. */
function validateItemName(value: string): string | undefined {
  if (!value.trim()) {
    return 'Name cannot be empty';
  }
  if (!validateName(sanitizeName(value.trim()))) {
    return 'No valid file name can be made from this name';
  }
  return undefined;
}

/**
 * Update the display name inside a request or folder file without changing anything else.
 * Writes go through an open Bruno editor, and are refused while it has unsaved changes.
 */
async function updateNameInFile(uri: vscode.Uri, kind: 'request' | 'folder' | 'collection', name: string, format: CollectionFormat): Promise<void> {
  const content = await readText(uri);

  if (kind === 'collection') {
    // `uri` is the collection's config file: bruno.json or opencollection.yml.
    if (format === 'bru') {
      const config = JSON.parse(content) as Record<string, unknown>;
      config.name = name;
      await writeThroughEditor(uri, await stringifyJson(config));
    } else {
      const { collectionRoot, brunoConfig } = parseCollection(content, { format });
      brunoConfig.name = name;
      await writeThroughEditor(uri, await stringifyCollection(collectionRoot, brunoConfig, { format }));
    }
    return;
  }

  if (kind === 'request') {
    const parsed = parseRequest(content, { format });
    parsed.name = name;
    await writeThroughEditor(uri, await stringifyRequest(parsed, { format }));
  } else {
    const parsed = parseFolder(content, { format }) ?? {};
    parsed.meta = { ...(parsed.meta ?? {}), name };
    await writeThroughEditor(uri, await stringifyFolder(parsed, { format }));
  }
}

/** The New Request picker's entries: a kind of empty request, or one filled from a curl command. */
type NewRequestType = RequestKind | 'curl';

/** What `pickCollectionFormat` resolves to when its Back button is pressed. */
const BACK = Symbol('back');

const REQUEST_TYPES: (vscode.QuickPickItem & { value: NewRequestType })[] = [
  { label: 'HTTP', value: 'http' },
  { label: 'GraphQL', value: 'graphql' },
  { label: 'gRPC', value: 'grpc' },
  { label: 'WebSocket', value: 'ws' },
  { label: 'From cURL', description: 'An HTTP or GraphQL request filled from a curl command', value: 'curl' }
];

interface NewRequestFile<Type extends ItemType, Request> {
  type: Type;
  name: string;
  seq: number;
  request: Request;
}

type HttpRequestTemplate =
  | (NewRequestFile<'http-request', HttpRequest> & { settings: HttpItemSettings })
  | (NewRequestFile<'graphql-request', HttpRequest> & { settings: HttpItemSettings });

/** A freshly created request as handed to the filestore, discriminated on `type`. */
export type NewRequestTemplate =
  | HttpRequestTemplate
  | NewRequestFile<'grpc-request', GrpcRequest>
  | NewRequestFile<'ws-request', WebSocketRequest>;

/**
 * The empty request Bruno creates for each kind, mirroring the webview's builders.
 * Headers always live under `request`: the filestore drops them anywhere else.
 */
function getNewRequestTemplate(type: 'http' | 'graphql', name: string, seq: number): HttpRequestTemplate;
function getNewRequestTemplate(type: Exclude<NewRequestType, 'curl'>, name: string, seq: number): NewRequestTemplate;
function getNewRequestTemplate(type: Exclude<NewRequestType, 'curl'>, name: string, seq: number): NewRequestTemplate {
  const shared: Pick<HttpRequest, 'headers' | 'auth' | 'vars' | 'assertions'> = {
    headers: [],
    auth: { mode: 'inherit' },
    vars: { req: [], res: [] },
    assertions: []
  };
  const emptyScripts: Pick<GrpcRequest, 'script' | 'tests'> = {
    script: { req: null, res: null },
    tests: null
  };

  switch (type) {
    case 'graphql':
      return {
        type: 'graphql-request',
        name,
        seq,
        request: {
          method: 'POST',
          url: '',
          params: [],
          body: { mode: 'graphql', graphql: { query: '', variables: '' } },
          ...shared
        },
        settings: { encodeUrl: true }
      };

    case 'grpc':
      return {
        type: 'grpc-request',
        name,
        seq,
        request: {
          url: '',
          body: { mode: 'grpc', grpc: [{ name: 'message 1', content: '{}' }] },
          ...shared,
          ...emptyScripts
        }
      };

    case 'ws':
      return {
        type: 'ws-request',
        name,
        seq,
        request: {
          url: '',
          body: { mode: 'ws', ws: [{ name: 'message 1', type: 'json', content: '{}' }] },
          ...shared,
          ...emptyScripts
        }
      };

    case 'http':
      return {
        type: 'http-request',
        name,
        seq,
        request: {
          method: 'GET',
          url: '',
          params: [],
          body: {
            mode: 'none',
            json: null,
            text: null,
            xml: null,
            sparql: null,
            multipartForm: [],
            formUrlEncoded: [],
            file: []
          },
          ...shared
        },
        settings: { encodeUrl: true }
      };
  }
}

type CurlRequest = NewTransientRequest & {
  type: 'http' | 'graphql';
  request: {
    url: string;
    method: string;
    headers: KeyValue[];
    params: HttpRequestParam[];
    body: unknown;
    auth?: unknown
  };
};

/**
 * An HTTP or GraphQL request carrying what the curl command says: URL, method,
 * headers, body and basic auth, with the URL's query and path params. It is GraphQL when the URL ends in /graphql or the
 * content type says so, the rule the webview's New Request form applies.
 */
function getRequestFromCurl(command: string): CurlRequest | undefined {
  const probe = getRequestFromCurlCommand(command);
  const contentType = probe?.headers?.find((header) => header.name.toLowerCase() === 'content-type')?.value;
  const isGraphql = probe?.url.endsWith('/graphql') || (typeof contentType === 'string' && contentType.includes('application/graphql'));
  const parsed = isGraphql ? getRequestFromCurlCommand(command, 'graphql-request') : probe;

  if (!parsed) {
    return undefined;
  }

  return {
    type: isGraphql ? 'graphql' : 'http',
    // A curl URL is already encoded; encoding it again would double-encode it.
    settings: { encodeUrl: false },
    request: {
      url: parsed.url,
      method: parsed.method.toUpperCase(),
      headers: (parsed.headers ?? []).map((header) => ({ uid: uuid(), ...header })),
      params: parseParamsFromUrl(parsed.url).map((param) => ({ uid: uuid(), ...param })),
      body: parsed.body,
      ...(parsed.auth ? { auth: parsed.auth } : {})
    }
  };
}

function getRequestTemplateFromCurl(command: string, name: string, seq: number): HttpRequestTemplate {
  const curl = getRequestFromCurl(command);
  const template = getNewRequestTemplate(curl?.type ?? 'http', name, seq);

  if (!curl) {
    return template;
  }

  return {
    ...template,
    settings: curl.settings as HttpItemSettings,
    request: {
      ...template.request,
      ...curl.request,
      // The parser's body is the webview's shape, which the filestore writes as is.
      body: curl.request.body as HttpRequestBody,
      auth: (curl.request.auth as HttpRequest['auth']) ?? template.request.auth ?? null
    }
  };
}

/** The curl command to turn into a request: the clipboard's when it holds one, else typed in. */
async function promptCurlCommand(): Promise<string | undefined> {
  const clipboard = normalizeCurlCommand(await vscode.env.clipboard.readText());

  const command = await vscode.window.showInputBox({
    prompt: 'cURL command',
    placeHolder: "curl -X POST https://api.example.com/users -H 'Content-Type: application/json' -d '{}'",
    value: isCurlCommand(clipboard) ? clipboard : '',
    ignoreFocusOut: true,
    validateInput: (value) => getRequestFromCurlCommand(normalizeCurlCommand(value)) ? undefined : 'Not a cURL command with a URL Bruno can read'
  });

  return command === undefined ? undefined : normalizeCurlCommand(command);
}

type SidebarCommands =
  | 'bruno.sidebar.refresh'
  | 'bruno.sidebar.collapseAll'
  | 'bruno.newRequest'
  | 'bruno.sidebar.createCollection'
  | 'bruno.sidebar.importCollection'
  | 'bruno.sidebar.search'
  | 'bruno.sidebar.clearSearch'
  | 'bruno.sidebar.openCollection'
  | 'bruno.sidebar.closeCollection'
  | 'bruno.sidebar.newRequest'
  | 'bruno.sidebar.newFolder'
  | 'bruno.sidebar.run'
  | 'bruno.sidebar.settings'
  | 'bruno.sidebar.click'
  | 'bruno.sidebar.clone'
  | 'bruno.sidebar.export'
  | 'bruno.sidebar.copy'
  | 'bruno.sidebar.paste'
  | 'bruno.sidebar.rename'
  | 'bruno.sidebar.moveUp'
  | 'bruno.sidebar.moveDown'
  | 'bruno.sidebar.delete'
  // One id per platform label; package.json shows the one matching isMac / isWindows / isLinux.
  | 'bruno.sidebar.revealInFinder'
  | 'bruno.sidebar.revealInFileExplorer'
  | 'bruno.sidebar.revealInFileManager'

type Copied = { uri: vscode.Uri; collection: CollectionRoot; type: Entity['type'] } | undefined;
type SetCopyFn = (value: Copied) => void;
type GetCopyFn = () => Copied;

export function registerSidebarCommands(
  context: vscode.ExtensionContext,
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): void {
  /** What Copy put aside; Paste reads it. One item at a time. */
  let copied: Copied;

  /** Menu clicks pass the item; keybindings pass nothing, so fall back to the selection. */
  const getTarget: GetTargetFn = (item: Entity | undefined, ...types: Entity['type'][]): Entity | undefined => {
    const candidate = item ?? treeView.selection[0];
    return candidate && types.includes(candidate.type) ? candidate : undefined;
  };

  const setCopy = (value: Copied): void => {
    copied = value;
  };

  const getCopy = (): Copied => copied;

  const register = (id: SidebarCommands, handler: (item?: Entity) => Promise<void> | void): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (item?: Entity) => {
      try {
        await handler(item);
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }));
  };

  register('bruno.sidebar.refresh', () => provider.refresh());

  // VS Code registers this for every tree view; only its title button is tied to showCollapseAll.
  register('bruno.sidebar.collapseAll', async () => {
    await vscode.commands.executeCommand(`workbench.actions.treeView.${NativeSidebarViewProvider.viewType}.collapseAll`);
  });

  register('bruno.newRequest', async () => {
    await handleNewTransientRequest(context);
  });

  // Answers the save flow of a scratch request with a collection to put it in; not user-facing.
  context.subscriptions.push(vscode.commands.registerCommand('bruno.sidebar.pickCollection', (placeHolder: string) => pickCollection(provider, placeHolder)));

  register('bruno.sidebar.search', () => {
    handleSearch(provider, treeView);
  });

  register('bruno.sidebar.clearSearch', () => {
    applyFilter(provider, treeView, '');
  });

  register('bruno.sidebar.createCollection', async () => {
    await handleCreateCollection(provider, treeView, openedCollections);
  });

  register('bruno.sidebar.importCollection', async () => {
    await handleImportCollection(provider, treeView, openedCollections);
  });

  register('bruno.sidebar.openCollection', async () => {
    await handleOpenCollection(provider, treeView, openedCollections);
  });

  register('bruno.sidebar.closeCollection', async (item) => {
    await handleCloseCollection(item, getTarget, openedCollections, setCopy, getCopy);
  });

  register('bruno.sidebar.newRequest', async (item) => {
    await handleNewRequest(item, getTarget);
  });

  register('bruno.sidebar.newFolder', async (item) => {
    await handleNewFolder(item, getTarget);
  });

  register('bruno.sidebar.run', async (item) => {
    await handleRequestsRun(item, getTarget, context);
  });

  register('bruno.sidebar.settings', async (item) => {
    await handleSettings(item, getTarget);
  });

  register('bruno.sidebar.click', async () => {
    await handleClick(getTarget, treeView);
  });

  register('bruno.sidebar.clone', async (item) => {
    await handleClone(item, getTarget, provider, treeView, openedCollections);
  });

  register('bruno.sidebar.export', async (item) => {
    await handleExport(item, getTarget);
  });

  register('bruno.sidebar.copy', async (item) => {
    await handleCopy(item, getTarget, setCopy);
  });

  register('bruno.sidebar.paste', async (item) => {
    await handlePaste(item, getTarget, setCopy, getCopy);
  });

  register('bruno.sidebar.rename', async (item) => {
    await handleRename(item, getTarget);
  });

  register('bruno.sidebar.moveUp', async (item) => {
    await handleMove(item, getTarget, 'up', provider);
  });

  register('bruno.sidebar.moveDown', async (item) => {
    await handleMove(item, getTarget, 'down', provider);
  });

  for (const id of ['bruno.sidebar.revealInFinder', 'bruno.sidebar.revealInFileExplorer', 'bruno.sidebar.revealInFileManager'] as const) {
    register(id, async (item) => {
      await handleRevealFileInOS(item, getTarget);
    });
  }

  register('bruno.sidebar.delete', async (item) => {
    await handleDelete(item, getTarget, setCopy, getCopy);
  });

  // Paste is hidden until something has been copied in this session.
  void vscode.commands.executeCommand('setContext', HAS_COPIED_ITEM_KEY, false);

  let lastActiveTabUri: string | undefined;
  let activeTabUri: string | undefined;

  // Select the row of the request shown in the active editor, so the tree
  // follows the editor the way the webview sidebar highlighted it.
  const selectActiveRequest = async (): Promise<void> => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const uri = input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText ? input.uri : undefined;
    const tabUri = uri?.toString();
    activeTabUri = tabUri;

    if (tabUri === lastActiveTabUri) {
      return;
    }

    if (!uri || !treeView.visible) {
      lastActiveTabUri = tabUri;

      return;
    }

    const entity = await provider.findRequestEntity(uri);
    if (!entity) {
      return;
    }

    await treeView.reveal(entity, { select: true, focus: false });

    if (activeTabUri === tabUri) {
      lastActiveTabUri = tabUri;
    }
  };

  const onTabsChanged = (): void => {
    // A reveal can fail while the tree is mid-refresh; the next tab change tries again.
    void selectActiveRequest().catch((): void => undefined);
  };
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(onTabsChanged),
    vscode.window.tabGroups.onDidChangeTabGroups(onTabsChanged)
  );
}

type GetTargetFn = (item: Entity | undefined, ...types: Entity['type'][]) => Entity | undefined;

/**
 * Open Collection: pick folders anywhere VS Code can read and keep them in the
 * tree across sessions. The dialog and every check go through the VS Code API,
 * so this works the same on a remote host or in the browser.
 */
const SEARCH_DEBOUNCE_MS = 150;

/**
 * Filter the tree by request name as the user types. Enter keeps the filter
 * and closes the box; Escape puts back whatever filter was active before.
 * The box stays open when focus moves to the tree, so a match can be opened
 * and the search refined without starting over.
 */
function handleSearch(provider: NativeSidebarViewProvider, treeView: vscode.TreeView<Entity>): void {
  const previous = provider.filter;

  const input = vscode.window.createInputBox();
  input.placeholder = 'Search requests by name';
  input.value = previous;
  input.ignoreFocusOut = true;

  let accepted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  input.onDidChangeValue((value) => {
    clearTimeout(timer);
    timer = setTimeout(() => applyFilter(provider, treeView, value), SEARCH_DEBOUNCE_MS);
  });

  input.onDidAccept(() => {
    accepted = true;
    input.hide();
  });

  input.onDidHide(() => {
    clearTimeout(timer);
    applyFilter(provider, treeView, accepted ? input.value : previous);
    input.dispose();
  });

  input.show();
}

/** Set the filter and say so above the tree, so that the users can see what filter is applied */
function applyFilter(provider: NativeSidebarViewProvider, treeView: vscode.TreeView<Entity>, text: string): void {
  provider.filter = text;
  treeView.message = provider.filter ? `Showing requests matching "${provider.filter}"` : '';
}

/**
 * Create an empty collection and show it. Same inputs as the Create Collection
 * form: a name, where to put it, and the file format. The folder is named
 * after the collection with file-unsafe characters swapped out.
 */
async function handleCreateCollection(
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): Promise<void> {
  const name = await vscode.window.showInputBox({ prompt: 'Collection name', validateInput: validateItemName });
  if (!name) {
    return;
  }

  // The format step has a Back button, which reopens the folder dialog where it was left.
  let location: vscode.Uri | undefined;
  let format: CollectionFormat | typeof BACK | undefined;
  do {
    location = await pickCollectionLocation(provider, 'Where should the collection be created?', location);
    if (!location) {
      return;
    }

    format = await pickCollectionFormat(location);
  } while (format === BACK);

  if (!format) {
    return;
  }

  const collectionName = name.trim();
  const dir = vscode.Uri.joinPath(location, sanitizeName(collectionName));
  if (await doesItExist(dir) && (await vscode.workspace.fs.readDirectory(dir)).length) {
    throw new Error(`A folder named "${basename(dir)}" already exists there and is not empty`);
  }

  await vscode.workspace.fs.createDirectory(dir);
  await writeCollectionConfig(dir, collectionName, format);
  await writeText(vscode.Uri.joinPath(dir, '.gitignore'), DEFAULT_GITIGNORE);
  await showNewCollection(provider, treeView, openedCollections, dir);
  showFeedback('Collection created');
}

/** An export that parsed, with the kind of document it holds. */
interface ExportCandidate {
  file: vscode.Uri;
  imported: ImportFile;
}

/** A Bruno collection zipped as its files; unpacked as it is, in its own format. */
interface ZipCandidate {
  file: vscode.Uri;
  zip: CollectionZip;
}

type ImportCandidate = ExportCandidate | ZipCandidate;

function isZipCandidate(candidate: ImportCandidate): candidate is ZipCandidate {
  return 'zip' in candidate;
}

function getCandidateName(candidate: ImportCandidate): string {
  return (
    isZipCandidate(candidate)
      ? candidate.zip.name
      : getImportedCollectionName(candidate.imported)
  ) ?? basename(candidate.file);
}

function getCandidateSource(candidate: ImportCandidate): string {
  return isZipCandidate(candidate) ? 'Bruno zip' : IMPORT_SOURCE_LABELS[candidate.imported.source];
}

interface ImportPickItem extends vscode.QuickPickItem {
  candidate: ImportCandidate;
}

/**
 * Import Postman, Insomnia, OpenAPI, WSDL, OpenCollection or Bruno exports, or
 * zipped Bruno collections, as new collections. The chosen files are listed
 * for review, where any can be unchecked and more added, then they share one
 * location, and the exports one format. Conversion runs here on the extension
 * host, and the files are written through workspace.fs, so the sources and the
 * destination can all be on a remote.
 */
async function handleImportCollection(
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): Promise<void> {
  const files = await pickImportFiles();
  if (!files.length) {
    return;
  }

  let candidates: ImportCandidate[];
  if (files.length === 1) {
    // One file is read on its own, so a file Bruno cannot import is an error rather than a note.
    const candidate = await readImportCandidate(files[0]);

    if (!isZipCandidate(candidate) && isUnbundledCollectionRoot(candidate.imported)) {
      const { file } = candidate;
      // Importing this would create an empty copy; the requests sit next to the file.
      const open = 'Open Collection';
      const choice = await vscode.window.showInformationMessage(
        `"${basename(file)}" is the config of a collection stored as separate files, not an export. Open that collection instead?`,
        open
      );
      if (choice === open) {
        await showNewCollection(provider, treeView, openedCollections, dirname(file));
      }
      return;
    }

    candidates = [candidate];
  } else {
    candidates = await readImportCandidates(files);
    if (!candidates.length) {
      return;
    }
  }

  // One file from a dialog that enables multi-select needs no review. Where the dialog can take
  // only one file at a time, the review is the only way to add the rest, so it shows even for one.
  const selected = candidates.length > 1 || usesSingleFileDialog()
    ? await reviewImportCandidates(candidates)
    : candidates;
  if (!selected?.length) {
    return;
  }

  /**
   * Only for openapi specs
   */
  const nonZipSelected = selected.filter((candidate): candidate is ExportCandidate => !isZipCandidate(candidate));

  let groupBy: 'tags' | 'path' | undefined;
  if (nonZipSelected.some(({ imported }) => imported.source === 'openapi')) {
    const grouping = await vscode.window.showQuickPick<vscode.QuickPickItem & { value: 'tags' | 'path' }>(
      [
        { label: 'Tags', description: 'Group requests by OpenAPI tags', value: 'tags' },
        { label: 'Paths', description: 'Group requests by URL path structure', value: 'path' }
      ],
      { placeHolder: 'How should the requests be grouped into folders?' }
    );
    if (!grouping) {
      return;
    }
    groupBy = grouping.value;
  }

  const location = await pickCollectionLocation(
    provider,
    selected.length === 1 ? 'Where should the imported collection be created?' : 'Where should the imported collections be created?'
  );
  if (!location) {
    return;
  }

  // A zip keeps the format it was written in; only converted exports need one chosen.
  const format = nonZipSelected.length ? await pickCollectionFormat() : undefined;
  if (nonZipSelected.length && !format) {
    return;
  }

  const dirs: vscode.Uri[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  const issues: string[] = [];

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: selected.length === 1
        ? `Importing ${getCandidateSource(selected[0])} collection`
        : `Importing ${selected.length} collections`
    },
    async (progress) => {
      for (const candidate of selected) {
        const { file } = candidate;
        progress.report({ message: basename(file) });
        try {
          if (isZipCandidate(candidate)) {
            dirs.push(await writeCollectionZip(candidate.zip, location));
            continue;
          }
          // Picked above whenever a candidate is not a zip.
          if (!format) {
            continue;
          }

          const converted = await convertToBruno(candidate.imported, { groupBy, collectionFormat: format });
          const written = await writeCollection(converted.collection, location, format);
          const { name } = converted.collection;

          dirs.push(written.dir);
          skipped.push(...written.skipped.map((request) => `${name}: ${request}`));

          // Scripts the converter could not translate, and the like. Each goes to the Bruno log for the details.
          for (const issue of converted.issues) {
            logsStore.addLog(issue.severity === 'error' ? 'error' : 'warn', [`[Import] ${name}: ${issue.path}: ${issue.message}`]);
            issues.push(issue.path);
          }
        } catch (err) {
          failed.push(`${basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  );

  if (dirs.length > 0) {
    await showNewCollection(provider, treeView, openedCollections, ...dirs);
    vscode.window.showInformationMessage(selected.length > 1 ? `${dirs.length} of ${selected.length} collections imported` : 'Collection imported');
  }

  if (failed.length) {
    vscode.window.showErrorMessage(`${failed.length} collection(s) could not be imported: ${failed.join('; ')}`);
  }

  if (skipped.length) {
    vscode.window.showWarningMessage(
      `${skipped.length} request(s) could not be converted and were left out: ${skipped.join(', ')}`
    );
  }

  if (issues.length) {
    vscode.window.showWarningMessage(
      `Imported with ${issues.length} issue(s); see the Bruno logs for details`
    );
  }
}

async function pickImportFiles(): Promise<vscode.Uri[]> {
  return await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: true,
    openLabel: 'Import',
    title: 'Choose collections or API specs to import',
    filters: { 'Collections and API specs': ['json', 'yaml', 'yml', 'wsdl', 'zip'] }
  }) ?? [];
}

/** A zip is told by its extension, anything else is parsed as an export. */
async function readImportCandidate(file: vscode.Uri): Promise<ImportCandidate> {
  const name = basename(file);

  if (name.toLowerCase().endsWith('.zip')) {
    return { file, zip: readCollectionZip(await vscode.workspace.fs.readFile(file), name) };
  }

  return { file, imported: readImportFile(await readText(file), name) };
}

/**
 * Read a batch of files, keeping those Bruno can import. The rest are reported
 * together rather than stopping the import.
 */
async function readImportCandidates(files: vscode.Uri[]): Promise<ImportCandidate[]> {
  const candidates: ImportCandidate[] = [];
  const leftOut: string[] = [];

  for (const file of files) {
    try {
      const candidate = await readImportCandidate(file);

      if (!isZipCandidate(candidate) && isUnbundledCollectionRoot(candidate.imported)) {
        leftOut.push(`"${basename(file)}" is the config of a collection stored as separate files; use Open Collection for it`);
        continue;
      }

      candidates.push(candidate);
    } catch (err) {
      leftOut.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (leftOut.length) {
    vscode.window.showWarningMessage(`${leftOut.length} file(s) were left out. ${leftOut.join('. ')}`);
  }

  return candidates;
}

/**
 * True where showOpenDialog picks a single file: VS Code's simple dialog, which
 * the workbench uses in a browser, for a remote workspace, or when enabled.
 */
function usesSingleFileDialog(): boolean {
  return vscode.env.uiKind === vscode.UIKind.Web
    || vscode.env.remoteName !== undefined
    || vscode.workspace.getConfiguration('files').get<boolean>('simpleDialog.enable') === true;
}

/**
 * List the files for review in a multi-select quick pick, every one checked.
 * Its "Add files" button opens the file dialog again, which is how more than
 * one file gets in where the dialog picks a single file at a time (the simple
 * dialog of remote and browser workbenches). Resolves to the checked files,
 * or undefined when dismissed.
 */
function reviewImportCandidates(initial: ImportCandidate[]): Promise<ImportCandidate[] | undefined> {
  const addFiles: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('add'), tooltip: 'Add files' };
  const candidates = [...initial];

  const picker = vscode.window.createQuickPick<ImportPickItem>();
  picker.title = 'Collections to import';
  picker.placeholder = 'Unchecked collections are left out';
  picker.canSelectMany = true;
  picker.buttons = [addFiles];

  const showItems = (checked: Set<ImportCandidate>): void => {
    picker.items = candidates.map((candidate) => ({
      label: getCandidateName(candidate),
      description: `${getCandidateSource(candidate)} · ${basename(candidate.file)}`,
      candidate
    }));
    picker.selectedItems = picker.items.filter((item) => checked.has(item.candidate));
  };

  showItems(new Set(candidates));

  return new Promise((resolve, reject) => {
    // The file dialog takes the quick input over, which hides the picker; that hide is not a dismissal.
    let addingFiles = false;

    picker.onDidTriggerButton(() => {
      addingFiles = true;
      const checked = new Set(picker.selectedItems.map((item) => item.candidate));

      void (async () => {
        const knownFiles = new Set(candidates.map(({ file }) => file.toString()));
        const files = (await pickImportFiles()).filter((file) => !knownFiles.has(file.toString()));

        for (const candidate of await readImportCandidates(files)) {
          candidates.push(candidate);
          checked.add(candidate);
        }

        showItems(checked);
        addingFiles = false;
        picker.show();
      })().catch((err: unknown) => {
        picker.dispose();
        reject(err);
      });
    });

    picker.onDidAccept(() => {
      resolve(picker.selectedItems.map((item) => item.candidate));
      picker.hide();
    });

    picker.onDidHide(() => {
      if (!addingFiles) {
        resolve(undefined);
        picker.dispose();
      }
    });

    picker.show();
  });
}

/**
 * A folder to create a collection in; refuses one inside a collection already
 * shown, which the tree would hide. The dialog opens at `defaultUri`, else at
 * the workspace.
 */
async function pickCollectionLocation(
  provider: NativeSidebarViewProvider,
  title: string,
  defaultUri: vscode.Uri | undefined = vscode.workspace.workspaceFolders?.[0]?.uri
): Promise<vscode.Uri | undefined> {
  const [location] = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Create Here',
    title,
    ...(defaultUri && { defaultUri })
  }) ?? [];
  if (!location) {
    return undefined;
  }

  const enclosedCollection = await provider.findRootEntity(location);
  if (enclosedCollection) {
    throw new Error(`Cannot create a collection inside the collection "${enclosedCollection.label}"`);
  }

  return location;
}

/**
 * The file format for a new collection. Given the `location` it goes in, the
 * picker names it and offers a Back button to change it, resolving to `BACK`.
 * Resolves to undefined when dismissed.
 */
function pickCollectionFormat(): Promise<CollectionFormat | undefined>;
function pickCollectionFormat(location: vscode.Uri): Promise<CollectionFormat | typeof BACK | undefined>;
function pickCollectionFormat(location?: vscode.Uri): Promise<CollectionFormat | typeof BACK | undefined> {
  const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { value: CollectionFormat }>();
  picker.items = [
    { label: 'OpenCollection (YAML)', description: 'Industry-standard YAML format (.yml files)', value: 'yml' },
    { label: 'BRU', description: "Bruno's native file format (.bru files)", value: 'bru' }
  ];
  picker.placeholder = 'File format for the requests in this collection';

  if (location) {
    picker.title = `Location: ${location.fsPath}`;
    picker.buttons = [vscode.QuickInputButtons.Back];
  }

  return new Promise((resolve) => {
    let result: CollectionFormat | typeof BACK | undefined;

    picker.onDidTriggerButton(() => {
      result = BACK;
      picker.hide();
    });

    // With a filter that matches no format nothing is selected, and Enter is ignored as `showQuickPick` does.
    picker.onDidAccept(() => {
      const [selected] = picker.selectedItems;
      if (!selected) {
        return;
      }

      result = selected.value;
      picker.hide();
    });

    picker.onDidHide(() => {
      resolve(result);
      picker.dispose();
    });

    picker.show();
  });
}

/** Put a collection that was just written on disk into the tree and select it. */
async function showNewCollection(
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections,
  ...dirs: vscode.Uri[]
): Promise<void> {
  for (const dir of dirs) {
    // Inside a workspace folder the scan finds it on its own; elsewhere it has to be remembered.
    if (!vscode.workspace.getWorkspaceFolder(dir)) {
      await openedCollections.add(dir);
    }
  }

  await revealCollection(provider, treeView, dirs[0]);
}

/** Rescan now rather than after the debounce, so the collection at `uri` is there to select. */
async function revealCollection(
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  uri: vscode.Uri
): Promise<void> {
  provider.refresh();
  const entity = await provider.findRootEntity(uri);
  if (entity) {
    await treeView.reveal(entity, { select: true, focus: true, expand: true });
  }
}

async function handleOpenCollection(
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): Promise<void> {
  const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const pickedCollections = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: true,
    openLabel: 'Open Collection(s)',
    title: 'Open Bruno Collection(s)',
    ...(defaultUri && { defaultUri })
  });

  if (!pickedCollections?.length) {
    return;
  }

  const notCollections: string[] = [];
  let lastOpened: vscode.Uri | undefined;
  let addedCount = 0;

  for (const uri of pickedCollections) {
    if (!(await findCollectionConfig(uri))) {
      notCollections.push(basename(uri));
      continue;
    }

    const shown = await provider.findRootEntity(uri);

    if (shown && !isSameDir(shown.uri, uri)) {
      // The tree hides collections nested in another, so this one would be stored but never shown.
      vscode.window.showInformationMessage(`"${basename(uri)}" is inside the collection "${shown.label}", which is already shown`);
    } else if (shown?.collection.source === 'workspace') {
      vscode.window.showInformationMessage(`"${shown.label}" is already shown from the workspace`);
    } else if (openedCollections.has(uri)) {
      showFeedback(`"${shown?.label ?? basename(uri)}" is already open`);
    } else {
      await openedCollections.add(uri);
      addedCount++;
    }
    lastOpened = uri;
  }

  if (addedCount) {
    showFeedback(addedCount > 1 ? 'Collections added' : 'Collection added');
  }

  if (lastOpened) {
    await revealCollection(provider, treeView, lastOpened);
  }

  if (notCollections.length) {
    vscode.window.showWarningMessage(
      `Not a Bruno collection (no bruno.json or opencollection.yml): ${notCollections.join(', ')}`
    );
  }
}

/** Take an opened collection out of Bruno, and move its folder to the trash when the user asks for that. */
async function handleCloseCollection(
  item: Entity | undefined,
  getTarget: GetTargetFn,
  openedCollections: OpenedCollections,
  setCopy: SetCopyFn,
  getCopy: GetCopyFn
): Promise<void> {
  const entity = getTarget(item, 'collection');
  // Workspace collections come from the folders VS Code has open; closing those is the Explorer's job.
  if (!entity || entity.collection.source !== 'opened') {
    return;
  }

  const REMOVE = 'Remove from Bruno';
  const TRASH = 'Move to Trash';
  // A folder that cannot be read right now cannot be deleted either.
  const canDelete = entity.collection.available;
  const answer = await vscode.window.showWarningMessage(
    `Remove "${entity.label}"?`,
    {
      modal: true,
      detail: canDelete
        ? `"${REMOVE}" keeps the files on disk. "${TRASH}" moves the folder and everything inside it to the trash:\n${entity.uri.fsPath}`
        : 'The files on disk are kept.'
    },
    ...(canDelete ? [REMOVE, TRASH] : [REMOVE])
  );

  // The collection can have been removed from another window while the question was open.
  if (!answer || !openedCollections.has(entity.uri)) {
    return;
  }

  // Only the collection's Bruno editors close, unless its files go too.
  if (!(await closeBrunoEditorsUnder(entity.uri))) {
    return;
  }

  if (answer === TRASH) {
    // A cancelled save prompt keeps the files: they hold edits that would be lost.
    if (!(await closeTabsUnder(entity.uri)) || !(await moveToTrash(entity.uri, entity.label))) {
      return;
    }

    await forgetCopiedUnder(entity.uri, setCopy, getCopy);
  }

  await openedCollections.remove(entity.uri);

  // The editor side tracks the collection by path on its own: stop watching it
  // and drop it from the list the next session reopens, as the webview sidebar did.
  collectionWatcher.removeWatcher(entity.uri.fsPath);
  new LastOpenedCollections().remove(entity.uri.fsPath);
}

/** Open an unsaved request in the Scratch collection; it goes into a real one when saved. */
async function handleNewTransientRequest(context: vscode.ExtensionContext): Promise<void> {
  const requestType = await vscode.window.showQuickPick(REQUEST_TYPES, { placeHolder: 'Request type' });

  if (!requestType) {
    return;
  }

  if (requestType.value === 'curl') {
    const command = await promptCurlCommand();
    const curl = command ? getRequestFromCurl(command) : undefined;

    if (curl) {
      await openScratchRequest(context, curl);
    }

    return;
  }

  await openScratchRequest(context, { type: requestType.value });
}

/**
 * Pick an opened collection to save the request in. Local ones only for now: the request
 * panel loads its collection through the Node-fs runtime, which cannot follow a remote URI yet.
 */
async function pickCollection(provider: NativeSidebarViewProvider, placeHolder: string): Promise<CollectionRoot | undefined> {
  const collections = (await provider.listCollections()).filter((collection) => collection.uri.scheme === 'file');

  if (collections.length === 0) {
    vscode.window.showInformationMessage('Open or create a collection to save the request in.');
    return undefined;
  }

  const picked = collections.length === 1
    ? collections[0]
    : (await vscode.window.showQuickPick(
      collections.map(
        (collection) => ({ label: collection.name, description: collection.uri.fsPath, collection })
      ),
      { placeHolder }
    ))?.collection;

  return picked;
}

async function handleNewRequest(item: Entity | undefined, getTarget: GetTargetFn) {
  const parent = getTarget(item, 'collection', 'folder');
  if (!parent) {
    return;
  }

  const requestType = await vscode.window.showQuickPick(REQUEST_TYPES, { placeHolder: 'Request type' });
  if (!requestType) {
    return;
  }

  let curlCommand = '';
  if (requestType.value === 'curl') {
    const command = await promptCurlCommand();
    if (!command) {
      return;
    }
    curlCommand = command;
  }

  const name = await vscode.window.showInputBox({ prompt: 'Request name', validateInput: validateItemName });
  if (!name) {
    return;
  }

  const { format } = parent.collection;
  const uri = getRequestFileUri(parent.uri, name, format);

  if (await doesItExist(uri)) {
    throw new Error(`A request file named "${basename(uri)}" already exists here`);
  }

  const seq = await getNextSequenceNumber(parent.uri, format);
  const template = requestType.value === 'curl'
    ? getRequestTemplateFromCurl(curlCommand, name.trim(), seq)
    : getNewRequestTemplate(requestType.value, name.trim(), seq);

  await writeText(uri, await stringifyRequest(template, { format }));
  showFeedback('New request created');

  await vscode.commands.executeCommand('vscode.openWith', uri, BrunoEditorProvider.viewType);
}

async function handleNewFolder(item: Entity | undefined, getTarget: GetTargetFn) {
  const parent = getTarget(item, 'collection', 'folder');
  if (!parent) {
    return;
  }

  const name = await vscode.window.showInputBox({ prompt: 'Folder name', validateInput: validateItemName });
  if (!name) {
    return;
  }

  const folderName = sanitizeName(name.trim());
  const uri = vscode.Uri.joinPath(parent.uri, folderName);

  if (await doesItExist(uri)) {
    throw new Error(`A folder named "${folderName}" already exists here`);
  }

  const { format } = parent.collection;
  await vscode.workspace.fs.createDirectory(uri);
  await writeText(
    vscode.Uri.joinPath(uri, `folder.${format}`),
    await stringifyFolder(defaultFolderRoot(name.trim()), { format })
  );
  showFeedback('Folder created');
}

async function handleRequestsRun(item: Entity | undefined, getTarget: GetTargetFn, context: vscode.ExtensionContext) {
  const entity = getTarget(item, 'collection', 'folder');
  if (!entity) {
    return;
  }

  if (entity.uri.scheme !== 'file') {
    throw new Error('The runner can only run collections on the local file system');
  }

  // The runner scopes by folder uid; without one it runs the whole collection.
  const folderUid = entity.type === 'folder' ? entity.uid : undefined;
  await openRunnerPanel(context, entity.collection.uri.fsPath, entity.uri.fsPath, folderUid);
}

/**
 * A click on a collection's or folder's name: open its settings, then expand it.
 * With a command set on the row, VS Code leaves expanding to the chevron, so the
 * expand is done here. It comes second so a failed reveal cannot keep the settings closed.
 */
async function handleClick(getTarget: GetTargetFn, treeView: vscode.TreeView<Entity>) {
  const entity = getTarget(undefined, 'collection', 'folder');
  if (!entity) {
    return;
  }

  await openSettingsFile(entity);
  await Promise.resolve(
    treeView.reveal(entity, { expand: true, select: true, focus: false })
  ).catch(
    (): void => undefined
  );
}

/** The context menu's Settings entry: the settings alone, with the row left as it is. */
async function handleSettings(item: Entity | undefined, getTarget: GetTargetFn) {
  const entity = getTarget(item, 'collection', 'folder');
  if (!entity) {
    return;
  }

  await openSettingsFile(entity);
}

/** Open the collection's or folder's settings file in the Bruno editor, writing a default one first if it has none. */
async function openSettingsFile(entity: Entity): Promise<void> {
  const { format, name } = entity.collection;
  let file: vscode.Uri;

  if (entity.type === 'collection') {
    // A YAML collection keeps its settings in the opencollection file that identified it, .yml or .yaml.
    // A BRU one keeps them in collection.bru, which it has only once something was set.
    if (format === 'yml') {
      const config = await findCollectionConfig(entity.uri);
      if (!config) {
        throw new Error(`"${entity.label}" has no opencollection.yml or opencollection.yaml`);
      }
      file = config;
    } else {
      file = vscode.Uri.joinPath(entity.uri, 'collection.bru');

      if (!(await doesItExist(file))) {
        await writeText(file, await stringifyCollection(defaultCollectionRoot(name), defaultBrunoConfig(name, format), { format }));
      }
    }
  } else {
    // A folder created outside Bruno has no folder file yet; the editor needs one to show.
    file = vscode.Uri.joinPath(entity.uri, `folder.${format}`);

    if (!(await doesItExist(file))) {
      await writeText(file, await stringifyFolder(defaultFolderRoot(entity.label), { format }));
    }
  }

  await vscode.commands.executeCommand('vscode.openWith', file, BrunoEditorProvider.viewType);
}

async function handleClone(
  item: Entity | undefined,
  getTarget: GetTargetFn,
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
) {
  const entity = getTarget(item, 'collection', 'folder', 'request');
  if (!entity || (entity.type === 'collection' && !entity.collection.available)) {
    return;
  }

  const prompts: Record<Entity['type'], string> = {
    collection: 'Name for the cloned collection',
    folder: 'Name for the cloned folder',
    request: 'Name for the cloned request'
  };

  const name = await vscode.window.showInputBox({
    prompt: prompts[entity.type],
    value: `${entity.label} copy`,
    validateInput: validateItemName
  });

  if (!name) {
    return;
  }

  if (entity.type === 'collection') {
    await cloneCollection(entity, name.trim(), provider, treeView, openedCollections);
    return;
  }

  const { format } = entity.collection;
  const parent = dirname(entity.uri);

  if (entity.type === 'request') {
    const uri = getRequestFileUri(parent, name, format);
    if (await doesItExist(uri)) {
      throw new Error(`A request file named "${basename(uri)}" already exists here`);
    }

    const parsed = parseRequest(await readText(entity.uri), { format });
    parsed.name = name.trim();
    parsed.seq = await getNextSequenceNumber(parent, format);

    await writeText(uri, await stringifyRequest(parsed, { format }));
    showFeedback('Request cloned');

    return;
  }

  const uri = vscode.Uri.joinPath(parent, sanitizeName(name.trim()));
  if (await doesItExist(uri)) {
    throw new Error(`A folder named "${basename(uri)}" already exists here`);
  }

  await vscode.workspace.fs.copy(entity.uri, uri, { overwrite: false });

  const folderFile = vscode.Uri.joinPath(uri, `folder.${format}`);
  if (await doesItExist(folderFile)) {
    await updateNameInFile(folderFile, 'folder', name.trim(), format);
  }
  showFeedback('Folder cloned');
}

/** Copy the collection's folder to a chosen location under `name`, rename it inside, and show it. */
async function cloneCollection(
  entity: Entity,
  name: string,
  provider: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): Promise<void> {
  const location = await pickCollectionLocation(provider, 'Where should the clone be created?');
  if (!location) {
    return;
  }

  const dir = vscode.Uri.joinPath(location, sanitizeName(name));
  if (await doesItExist(dir)) {
    throw new Error(`A folder named "${basename(dir)}" already exists there`);
  }

  await vscode.workspace.fs.copy(entity.uri, dir, { overwrite: false });

  const config = await findCollectionConfig(dir);
  if (config) {
    await updateNameInFile(config, 'collection', name, entity.collection.format);
  }

  await showNewCollection(provider, treeView, openedCollections, dir);
  showFeedback('Collection cloned');
}

async function handleExport(item: Entity | undefined, getTarget: GetTargetFn): Promise<void> {
  const entity = getTarget(item, 'collection');
  if (!entity) {
    return;
  }

  await openCollectionPanel(entity, 'bruno.openExportCollection');
}

/**
 * The Clone and Export panels predate the native sidebar and take a collection
 * uid plus a local path, so they are only offered for collections on disk.
 */
async function openCollectionPanel(entity: Entity, command: 'bruno.openExportCollection'): Promise<void> {
  if (!entity.collection.available) {
    return;
  }
  if (entity.uri.scheme !== 'file') {
    throw new Error('This is only available for collections on the local file system');
  }

  await vscode.commands.executeCommand(command, entity.uid, entity.uri.fsPath);
}

async function handleCopy(item: Entity | undefined, getTarget: GetTargetFn, setCopy: SetCopyFn) {
  const entity = getTarget(item, 'folder', 'request');
  if (!entity) {
    return;
  }

  setCopy({ uri: entity.uri, collection: entity.collection, type: entity.type });
  await vscode.commands.executeCommand('setContext', HAS_COPIED_ITEM_KEY, true);
}

async function handlePaste(item: Entity | undefined, getTarget: GetTargetFn, setCopy: SetCopyFn, getCopy: GetCopyFn) {
  const target = getTarget(item, 'collection', 'folder', 'request');
  // A request holds nothing, so pasting on one puts the copy beside it.
  const parent = target?.type === 'request' ? { uri: dirname(target.uri), collection: target.collection } : target;
  const copied = getCopy();

  if (!parent || !copied) {
    return;
  }

  if (!(await doesItExist(copied.uri))) {
    setCopy(undefined);
    await vscode.commands.executeCommand('setContext', HAS_COPIED_ITEM_KEY, false);
    throw new Error('The copied item no longer exists');
  }

  const sourceFormat = copied.collection.format;
  const { format } = parent.collection;
  const sourceName = basename(copied.uri);

  if (copied.type === 'folder') {
    if (sourceFormat !== format) {
      throw new Error('Folders cannot be pasted between bru and yml collections');
    }

    if (copied.uri.toString() === parent.uri.toString() || isInside(parent.uri, copied.uri)) {
      throw new Error('A folder cannot be pasted into itself');
    }

    const dest = await getUniqueUri(parent.uri, sourceName, '');
    await vscode.workspace.fs.copy(copied.uri, dest, { overwrite: false });

    // As for a request, the folder's own name picks up the " copy" suffix its directory did.
    // Without a name of its own the folder shows its directory's, which already carries it.
    const suffix = basename(dest).slice(sourceName.length);
    const folderFile = vscode.Uri.joinPath(dest, `folder.${format}`);
    if (suffix && await doesItExist(folderFile)) {
      const { meta } = parseFolder(await readText(folderFile), { format }) ?? {};
      // The parser substitutes "Untitled Folder" when the file carries no name.
      if (meta?.name && meta.name !== 'Untitled Folder') {
        await updateNameInFile(folderFile, 'folder', `${meta.name}${suffix}`, format);
      }
    }

    return;
  }

  const stem = sourceName.slice(0, -(`.${sourceFormat}`.length));
  const dest = await getUniqueUri(parent.uri, stem, `.${format}`);

  // Re-serialise so the content always matches the destination's extension.
  const parsed = parseRequest(await readText(copied.uri), { format: sourceFormat });
  // Keep the request's own name, with the " copy" suffix the file name may have picked up.
  const suffix = basename(dest).slice(stem.length, -(`.${format}`.length));
  parsed.name = `${parsed.name || stem}${suffix}`;
  parsed.seq = await getNextSequenceNumber(parent.uri, format);

  await writeText(dest, await stringifyRequest(parsed, { format }));
}

async function handleRename(item: Entity | undefined, getTarget: GetTargetFn) {
  const entity = getTarget(item, 'collection', 'folder', 'request');
  if (!entity || (entity.type === 'collection' && !entity.collection.available)) {
    return;
  }

  const name = await vscode.window.showInputBox({
    prompt: 'New name',
    value: entity.label,
    validateInput: validateItemName
  });

  if (!name || name.trim() === entity.label) {
    return;
  }

  const { format } = entity.collection;

  if (entity.type === 'collection') {
    // Like the webview: the display name changes, the directory keeps its name.
    const config = await findCollectionConfig(entity.uri);
    if (!config) {
      throw new Error(`"${entity.label}" has no bruno.json or opencollection.yml`);
    }
    await updateNameInFile(config, 'collection', name.trim(), format);
    // Open editors show the collection's name and update it on this event.
    broadcastToAllWebviews('main:collection-renamed', { collectionPathname: posixifyPath(entity.uri.fsPath), newName: name.trim() });
    showFeedback('Collection renamed');

    return;
  }

  const parent = dirname(entity.uri);
  const newUri = entity.type === 'request'
    ? getRequestFileUri(parent, name, format)
    : vscode.Uri.joinPath(parent, sanitizeName(name.trim()));

  const moving = newUri.toString() !== entity.uri.toString();
  // On a case-insensitive file system a case-only rename finds the item itself at newUri.
  const caseOnly = newUri.toString().toLowerCase() === entity.uri.toString().toLowerCase();
  if (moving && !caseOnly && await doesItExist(newUri)) {
    throw new Error(`"${basename(newUri)}" already exists here`);
  }

  // Update the name inside the file first, then move it so open editors follow.
  if (entity.type === 'request') {
    await updateNameInFile(entity.uri, 'request', name.trim(), format);
  } else {
    const folderFile = vscode.Uri.joinPath(entity.uri, `folder.${format}`);
    if (await doesItExist(folderFile)) {
      await updateNameInFile(folderFile, 'folder', name.trim(), format);
    }
  }

  if (moving) {
    await moveWithEditors(entity.uri, newUri);
  }
  showFeedback(entity.type === 'request' ? 'Request renamed' : 'Folder renamed');
}

/** Move Up / Move Down: one place among the folders, or the requests, of the same directory. */
async function handleMove(item: Entity | undefined, getTarget: GetTargetFn, direction: 'up' | 'down', provider: NativeSidebarViewProvider) {
  const entity = getTarget(item, 'folder', 'request');

  if (!entity || !isMovable(entity)) {
    return;
  }

  await vscode.window.withProgress(
    { location: { viewId: NativeSidebarViewProvider.viewType } },
    () => shiftItem(provider, entity, direction)
  );
}

async function handleRevealFileInOS(item: Entity | undefined, getTarget: GetTargetFn) {
  const entity = getTarget(item, 'collection', 'folder', 'request');

  if (!entity) {
    return;
  }

  if (entity.uri.scheme !== 'file') {
    throw new Error('This item is not on the local file system');
  }

  await vscode.commands.executeCommand('revealFileInOS', entity.uri);
}

async function handleDelete(item: Entity | undefined, getTarget: GetTargetFn, setCopy: SetCopyFn, getCopy: GetCopyFn) {
  const entity = getTarget(item, 'folder', 'request');

  if (!entity) {
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Delete "${entity.label}"?`,
    { modal: true, detail: entity.type === 'folder' ? 'The folder and everything inside it will be moved to the trash.' : 'The request will be moved to the trash.' },
    'Delete'
  );

  if (confirm !== 'Delete') {
    return;
  }

  // A cancelled save prompt keeps the files: they hold edits that would be lost.
  if (!(await closeTabsUnder(entity.uri)) || !(await moveToTrash(entity.uri, entity.label))) {
    return;
  }

  await forgetCopiedUnder(entity.uri, setCopy, getCopy);
}

/** Make sure anything deleted isn't persisted as being copied. */
async function forgetCopiedUnder(uri: vscode.Uri, setCopy: SetCopyFn, getCopy: GetCopyFn): Promise<void> {
  const copied = getCopy();
  if (copied && (copied.uri.toString() === uri.toString() || isInside(copied.uri, uri))) {
    setCopy(undefined);
    await vscode.commands.executeCommand('setContext', HAS_COPIED_ITEM_KEY, false);
  }
}
