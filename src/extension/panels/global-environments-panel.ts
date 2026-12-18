import * as vscode from 'vscode';
import type {
  EnvironmentVariable,
  GlobalEnvironment,
  GlobalEnvironmentsHostMessage,
  GlobalEnvironmentsScreenMessage,
  GlobalEnvironmentsScreenState,
  UID
} from '@bruno-types';

import { isDraftModified } from '../../utils/environment';
import { uuid } from '../../utils/uuid';

import { globalEnvironmentsStore } from '../store/global-environments';
import type { DraftSave, EnvironmentExportFormat } from '../utils/environment';
import {
  buildEnvironmentExport,
  prepareDraftSave,
  prepareEnvironmentsForImport,
  readEnvironmentsToImport,
  resolveSelectedEnvironment,
  validateEnvironmentName
} from '../utils/environment';
import { basename, readText, writeText } from '../utils/file';
import { WebviewHelper } from '../webview/helper';

/**
 * The Global environments screen as a light webview. The host holds everything the screen shows
 * and sends it whole, so the webview is not retained while hidden: it is rebuilt from here each
 * time it comes back and says it is ready.
 */

let screen: vscode.WebviewPanel | undefined;
/** The environment picked in the list, kept here so it outlives a rebuilt webview. */
let selectedEnvironmentUid: UID | null = null;

/** The number of the last edit the webview on screen sent; a newly loaded one starts over. */
let lastEditRevision = 0;

/** Whether one of the screen's prompts is up; see `runPrompt`. */
let isPromptOpen = false;

const FEEDBACK_DURATION_MS = 3000;
/** The file or folder an export of more than one environment is written to. */
const EXPORT_BASE_NAME = 'bruno-global-environments';
const EXTENSION_ID = 'bruno-api-client.bruno';

/**
 * Unsaved edits of each environment's variables. They outlive a rebuilt webview, and the panel
 * until the question asked when it closes is answered.
 */
const drafts = new Map<UID, EnvironmentVariable[]>();

// What each platform's VS Code calls showing a file in the system's file manager
const REVEAL_LABEL = process.platform === 'darwin'
  ? 'Reveal in Finder'
  : process.platform === 'win32' ? 'Reveal in File Explorer' : 'Reveal in File Manager';

const showFeedback = (message: string): void => {
  vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: message },
    () => new Promise((resolve) => setTimeout(resolve, FEEDBACK_DURATION_MS))
  );
};

const findEnvironment = (environmentUid: UID): GlobalEnvironment | undefined => {
  return globalEnvironmentsStore.getGlobalEnvironments().find(
    ({ uid }) => uid === environmentUid
  );
};

const getSelectedEnvironment = () => {
  return resolveSelectedEnvironment(
    globalEnvironmentsStore.getGlobalEnvironments(),
    selectedEnvironmentUid,
    globalEnvironmentsStore.getActiveGlobalEnvironmentUid()
  );
};

/** The environments whose edit differs from what is saved. */
const getUnsavedEnvironments = (): GlobalEnvironment[] => {
  return globalEnvironmentsStore.getGlobalEnvironments().filter((environment) => {
    const draft = drafts.get(environment.uid);

    return draft !== undefined && isDraftModified(draft, environment);
  });
};

const readState = (): GlobalEnvironmentsScreenState => {
  const selectedEnvironment = getSelectedEnvironment();

  return {
    environments: globalEnvironmentsStore.getGlobalEnvironments(),
    activeEnvironmentUid: globalEnvironmentsStore.getActiveGlobalEnvironmentUid(),
    selectedEnvironmentUid: selectedEnvironment ? selectedEnvironment.uid : null,
    draft: selectedEnvironment ? drafts.get(selectedEnvironment.uid) ?? null : null,
    unsavedEnvironmentUids: getUnsavedEnvironments().map(({ uid }) => uid),
    editRevision: lastEditRevision
  };
};

/** Writes the edit of `environment` to the store when it can be saved and returns the save status. */
const saveDraft = (environment: GlobalEnvironment): DraftSave['status'] => {
  const draft = prepareDraftSave(
    drafts.get(environment.uid) ?? environment.variables,
    environment
  );

  if (draft.status === 'ready') {
    // The draft goes first: the store's change event sends the state
    drafts.delete(environment.uid);
    globalEnvironmentsStore.saveGlobalEnvironment({
      environmentUid: environment.uid,
      variables: draft.variables
    });
  }

  return draft.status;
};

/** Saves the edit of an environment: the one the Save button names, or the selected one for the save shortcut. */
export function saveGlobalEnvironmentOnScreen(environmentUid?: UID): void {
  const environment = screen && (environmentUid ? findEnvironment(environmentUid) : getSelectedEnvironment());

  if (!environment) {
    return;
  }

  const status = saveDraft(environment);

  if (status === 'unchanged') {
    showFeedback('No changes to save');

    return;
  }

  if (status === 'invalid') {
    vscode.window.showErrorMessage('Please fix validation errors before saving');

    return;
  }

  showFeedback('Changes saved successfully');
}

async function handleUnsavedEdits(context: vscode.ExtensionContext): Promise<void> {
  const unsaved = getUnsavedEnvironments();

  if (unsaved.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      unsaved.length === 1
        ? `Do you want to save the changes you made to the global environment "${unsaved[0].name}"?`
        : `Do you want to save the changes you made to ${unsaved.length} global environments?`,
      {
        modal: true,
        detail: unsaved.length === 1
          ? 'Your changes will be lost if you don\'t save them.'
          : `${unsaved.map(({ name }) => name).join('\n')}\n\nYour changes will be lost if you don't save them.`
      },
      'Save',
      'Don\'t Save'
    );

    // In case the user reopened the screen in some way
    if (screen) {
      return;
    }

    if (choice === undefined) {
      openGlobalEnvironmentsScreen(context);

      return;
    }

    // Read again: an environment may have been saved or deleted in another window meanwhile.
    // Only the environments the question named are saved
    const refusedEnvironments = choice === 'Save'
      ? getUnsavedEnvironments()
        .filter(({ uid }) => unsaved.some((environment) => environment.uid === uid))
        .filter((environment) => saveDraft(environment) === 'invalid')
      : [];

    if (refusedEnvironments.length > 0) {
      vscode.window.showErrorMessage('Please fix validation errors before saving');
      selectedEnvironmentUid = refusedEnvironments[0].uid;
      openGlobalEnvironmentsScreen(context);

      return;
    }

    if (choice === 'Save') {
      showFeedback('Changes saved successfully');
    }
  }

  selectedEnvironmentUid = null;
  drafts.clear();
}

/** Forgets the edits of environments that are gone, deleted here or in another window. */
const dropDraftsOfDeletedEnvironments = (): void => {
  const environments = globalEnvironmentsStore.getGlobalEnvironments();

  for (const uid of drafts.keys()) {
    if (!environments.some((environment) => environment.uid === uid)) {
      drafts.delete(uid);
    }
  }
};

const sendState = (): void => {
  if (!screen) {
    return;
  }

  screen.webview.postMessage({
    channel: 'main:global-environments-state',
    state: readState()
  } satisfies GlobalEnvironmentsHostMessage);
};

/** One prompt at a time to handle rage clicks */
const runPrompt = async (ask: () => Promise<void>): Promise<void> => {
  if (isPromptOpen) {
    return;
  }

  isPromptOpen = true;

  try {
    await ask();
  } finally {
    isPromptOpen = false;
  }
};

const askForEnvironmentName = async (title: string, prompt: string, value?: string, uid?: UID): Promise<string | undefined> => {
  const environments = globalEnvironmentsStore.getGlobalEnvironments();

  const name = await vscode.window.showInputBox({
    title,
    prompt,
    ...(value !== undefined && { value }),
    validateInput: (name) => validateEnvironmentName(uid, name, environments)
  });
  // Checked again: another window may have taken the name while the prompt was open
  const error = name && validateEnvironmentName(uid, name, globalEnvironmentsStore.getGlobalEnvironments());

  if (error) {
    vscode.window.showErrorMessage(error);

    return undefined;
  }

  return name;
};

const activateEnvironment = (environmentUid: UID): void => {
  const environment = findEnvironment(environmentUid);

  // The store clears the active environment when it is given a uid it does not have
  if (!environment) {
    return;
  }

  globalEnvironmentsStore.selectGlobalEnvironment({ environmentUid });
  showFeedback(`Environment "${environment.name}" activated`);
};

const createEnvironment = async (panel: vscode.WebviewPanel): Promise<void> => {
  const name = await askForEnvironmentName('Create Global Environment', 'Environment name');

  if (!name || screen !== panel) {
    return;
  }

  const uid = uuid();

  // Selected before it is stored: the store's change event sends the state
  selectedEnvironmentUid = uid;
  globalEnvironmentsStore.addGlobalEnvironment({ uid, name });
  // A new environment becomes the active one
  globalEnvironmentsStore.selectGlobalEnvironment({ environmentUid: uid });
  showFeedback('Global environment created!');
};

const renameEnvironment = async (panel: vscode.WebviewPanel, environmentUid: UID): Promise<void> => {
  const environment = findEnvironment(environmentUid);

  if (!environment) {
    return;
  }

  const name = await askForEnvironmentName('Rename Environment', 'Environment name', environment.name, environmentUid);

  // The environment may have been deleted in another window while the prompt was open
  if (!name || name === environment.name || screen !== panel || !findEnvironment(environmentUid)) {
    return;
  }

  globalEnvironmentsStore.renameGlobalEnvironment({ environmentUid, name });
  showFeedback('Environment renamed!');
};

const copyEnvironment = async (panel: vscode.WebviewPanel, environmentUid: UID): Promise<void> => {
  let environment = findEnvironment(environmentUid);

  if (!environment) {
    return;
  }

  const name = await askForEnvironmentName('Copy Environment', 'New environment name', `${environment.name} - Copy`);
  // Read again: the copy takes the variables saved now, not when the question was asked
  environment = findEnvironment(environmentUid);

  if (!name || !environment || screen !== panel) {
    return;
  }

  const uid = uuid();

  selectedEnvironmentUid = uid;
  globalEnvironmentsStore.copyGlobalEnvironment({ uid, name, variables: environment.variables });
  showFeedback('Global environment copied');
};

const deleteEnvironment = async (panel: vscode.WebviewPanel, environmentUid: UID): Promise<void> => {
  const environment = findEnvironment(environmentUid);

  if (!environment) {
    return;
  }

  const { name } = environment;
  const isActive = environmentUid === globalEnvironmentsStore.getActiveGlobalEnvironmentUid();
  const detail = `This permanently deletes ${name}. This cannot be undone.`;

  const choice = await vscode.window.showWarningMessage(
    `Delete "${name}"?`,
    {
      modal: true,
      detail: isActive
        ? `${detail}\n\n${name} is your active environment. Deleting it leaves no global environment selected.`
        : detail
    },
    'Delete'
  );

  if (screen !== panel) {
    return;
  }

  // VS Code does not always give the keyboard back to a webview when its dialog closes
  panel.reveal();

  if (choice !== 'Delete') {
    return;
  }

  globalEnvironmentsStore.deleteGlobalEnvironment({ environmentUid });
  showFeedback('Environment deleted successfully');
};

/** Where a file dialog opens: the workspace, when there is one. */
const getDialogFolder = (): vscode.Uri | undefined => {
  const [workspaceFolder] = vscode.workspace.workspaceFolders ?? [];

  return workspaceFolder ? workspaceFolder.uri : undefined;
};

/** What an exported file says wrote it. */
const getExportedUsing = (): string => {
  const extension = vscode.extensions.getExtension(EXTENSION_ID);

  return extension ? `Bruno VS Code Extension/v${extension.packageJSON.version}` : 'Bruno VS Code Extension';
};

const importEnvironments = async (panel: vscode.WebviewPanel): Promise<void> => {
  const defaultUri = getDialogFolder();
  const uris = await vscode.window.showOpenDialog({
    title: 'Import Global Environment',
    openLabel: 'Import',
    canSelectMany: true,
    filters: { JSON: ['json'] },
    ...(defaultUri && { defaultUri })
  });

  if (!uris || screen !== panel) {
    return;
  }

  try {
    const files = await Promise.all(uris.map(async (uri) => {
      return {
        fileName: basename(uri),
        text: await readText(uri)
      };
    }));

    if (screen !== panel) {
      return;
    }

    const { environments: importedEnvironments, unnamedCount } = readEnvironmentsToImport(files);
    const environments = prepareEnvironmentsForImport(importedEnvironments, globalEnvironmentsStore.getGlobalEnvironments());

    if (environments.length === 0) {
      vscode.window.showErrorMessage('No valid environments found to import');

      return;
    }

    if (unnamedCount > 0) {
      vscode.window.showWarningMessage(unnamedCount === 1
        ? 'An environment without a name was not imported'
        : `${unnamedCount} environments without a name were not imported`
      );
    }

    const { uid } = environments[environments.length - 1];

    // Selected before it is stored: the store's change event sends the state
    selectedEnvironmentUid = uid;
    environments.forEach((environment) => globalEnvironmentsStore.addGlobalEnvironment(environment));
    // The last one imported becomes the active one
    globalEnvironmentsStore.selectGlobalEnvironment({ environmentUid: uid });

    vscode.window.showInformationMessage(environments.length === 1
      ? 'Environment imported successfully'
      : `${environments.length} environments imported successfully`
    );
  } catch (error) {
    console.error('Error importing global environments:', error);
    vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Import environment failed');
  }
};

/** Every environment is selected, or only `environmentUid` when the export is asked for one. */
const exportEnvironments = async (panel: vscode.WebviewPanel, environmentUid?: UID): Promise<void> => {
  const pickedEnvironments = await vscode.window.showQuickPick(
    globalEnvironmentsStore.getGlobalEnvironments().map(({ uid, name }) => {
      return { label: name, picked: environmentUid === undefined || uid === environmentUid, uid };
    }),
    { title: 'Export Environments', placeHolder: 'Select the environments to export', canPickMany: true }
  );

  if (!pickedEnvironments || screen !== panel) {
    return;
  }

  if (pickedEnvironments.length === 0) {
    vscode.window.showWarningMessage('Please select at least one environment to export');

    return;
  }

  let format: EnvironmentExportFormat = 'single-object';

  if (pickedEnvironments.length > 1) {
    const choice = await vscode.window.showQuickPick<vscode.QuickPickItem & { format: EnvironmentExportFormat }>(
      [
        { label: 'Single JSON file', description: 'All environments in one JSON file', format: 'single-file' },
        { label: 'Separate files in folder', description: 'Each environment as a separate JSON file', format: 'folder' }
      ],
      { title: 'Export Environments', placeHolder: 'Select the export format' }
    );

    if (!choice || screen !== panel) {
      return;
    }

    format = choice.format;
  }

  const defaultUri = getDialogFolder();
  const [target] = await vscode.window.showOpenDialog({
    title: 'Export Environments',
    openLabel: 'Export',
    canSelectFiles: false,
    canSelectFolders: true,
    ...(defaultUri && { defaultUri })
  }) ?? [];

  if (!target || screen !== panel) {
    return;
  }

  // Read again: the export takes what is saved now, not when the first question was asked
  const environments = globalEnvironmentsStore.getGlobalEnvironments().filter(
    ({ uid }) => pickedEnvironments.some((item) => item.uid === uid)
  );

  // Deleted in another window while the questions were open
  if (environments.length < pickedEnvironments.length) {
    vscode.window.showErrorMessage('Some of the selected environments no longer exist. Export again.');

    return;
  }

  try {
    const takenNames = (await vscode.workspace.fs.readDirectory(target)).map(([name]) => name);

    if (screen !== panel) {
      return;
    }

    const { folder, files } = buildEnvironmentExport(environments, {
      format,
      baseName: EXPORT_BASE_NAME,
      existingFileNames: takenNames,
      exportedUsing: getExportedUsing()
    });
    const directory = folder ? vscode.Uri.joinPath(target, folder) : target;

    if (folder) {
      await vscode.workspace.fs.createDirectory(directory);
    }

    for (const { fileName, content } of files) {
      await writeText(vscode.Uri.joinPath(directory, fileName), JSON.stringify(content, null, 2));
    }

    const exported = folder ? directory : vscode.Uri.joinPath(directory, files[0].fileName);
    // Only a local file can be shown in the system's file manager
    const actions = exported.scheme === 'file' ? [REVEAL_LABEL] : [];

    // Not awaited: the notification stays until it is dismissed, and `runPrompt` opens no other prompt before this one returns
    vscode.window.showInformationMessage(
      folder ? `Environments exported successfully to ${folder} folder` : `Exported successfully to ${files[0].fileName}`,
      ...actions
    ).then((action) => {
      if (action) {
        vscode.commands.executeCommand('revealFileInOS', exported);
      }
    });
  } catch (error) {
    console.error('Error exporting global environments:', error);
    vscode.window.showErrorMessage('Failed to export global environments.');
  }
};

const ENVIRONMENT_MENU_ACTIONS = {
  export: exportEnvironments,
  rename: renameEnvironment,
  copy: copyEnvironment,
  delete: deleteEnvironment
};

export type EnvironmentMenuAction = keyof typeof ENVIRONMENT_MENU_ACTIONS;

/** Runs an entry of the right-click menu of an environment's row. */
export function runEnvironmentMenuAction(action: EnvironmentMenuAction, environmentUid: UID): void {
  const panel = screen;

  if (!panel) {
    return;
  }

  runPrompt(() => ENVIRONMENT_MENU_ACTIONS[action](panel, environmentUid))
    .catch(() => vscode.window.showErrorMessage(`Failed to ${action} the environment`));
}

const handleMessage = (panel: vscode.WebviewPanel, message: GlobalEnvironmentsScreenMessage): void => {
  switch (message.channel) {
    case 'global-environments:ready':
      lastEditRevision = 0;
      sendState();
      break;

    // An unknown uid is harmless: the state sent back names an environment that exists.
    case 'global-environments:select-environment':
      selectedEnvironmentUid = message.environmentUid;
      sendState();
      break;

    // The screen already shows what it sent, so nothing goes back
    case 'global-environments:edit-variables':
      if (typeof message.environmentUid === 'string' && Array.isArray(message.variables) && typeof message.revision === 'number') {
        drafts.set(message.environmentUid, message.variables);
        lastEditRevision = message.revision;
      }

      break;

    case 'global-environments:save':
      saveGlobalEnvironmentOnScreen(message.environmentUid);
      break;

    case 'global-environments:activate-environment':
      activateEnvironment(message.environmentUid);
      break;

    case 'global-environments:create-environment':
      runPrompt(() => createEnvironment(panel))
        .catch(() => vscode.window.showErrorMessage('An error occurred while creating the environment'));
      break;

    case 'global-environments:rename-environment':
      runEnvironmentMenuAction('rename', message.environmentUid);
      break;

    case 'global-environments:copy-environment':
      runEnvironmentMenuAction('copy', message.environmentUid);
      break;

    case 'global-environments:delete-environment':
      runEnvironmentMenuAction('delete', message.environmentUid);
      break;

    case 'global-environments:import-environments':
      runPrompt(() => importEnvironments(panel));
      break;

    case 'global-environments:export-environments':
      runPrompt(() => exportEnvironments(panel));
      break;

    case 'global-environments:reset':
      drafts.delete(message.environmentUid);
      sendState();
      break;
  }
};

export function openGlobalEnvironmentsScreen(context: vscode.ExtensionContext): void {
  if (screen) {
    screen.reveal();

    return;
  }

  const panel = vscode.window.createWebviewPanel('bruno.globalEnvironments', 'Global Environments', vscode.ViewColumn.One, {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist', 'screens')]
  });
  const { webview } = panel;

  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'bruno-icon.png');
  webview.html = WebviewHelper.getHtmlForScreen(webview, context.extensionUri, 'global-environments');
  screen = panel;

  const listeners = [
    globalEnvironmentsStore.onDidChange(() => {
      dropDraftsOfDeletedEnvironments();
      sendState();
    }),
    webview.onDidReceiveMessage((message: GlobalEnvironmentsScreenMessage) => {
      handleMessage(panel, message);
    })
  ];

  panel.onDidDispose(() => {
    screen = undefined;
    listeners.forEach((listener) => listener.dispose());
    handleUnsavedEdits(context);
  });
}
