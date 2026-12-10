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
import type { DraftSave } from '../utils/environment';
import { validateEnvironmentName, prepareDraftSave, resolveSelectedEnvironment } from '../utils/environment';
import { WebviewHelper } from '../webview/helper';

/**
 * The Global environments screen as a light webview. The host holds everything the screen shows
 * and sends it whole, so the webview is not retained while hidden: it is rebuilt from here each
 * time it comes back and says it is ready.
 */

let screen: vscode.WebviewPanel | undefined;
/** The environment picked in the list, kept here so it outlives a rebuilt webview. */
let selectedEnvironmentUid: UID | null = null;

/** Whether one of the screen's prompts is up; see `runPrompt`. */
let isPromptOpen = false;

const FEEDBACK_DURATION_MS = 3000;

/**
 * Unsaved edits of each environment's variables. They outlive a rebuilt webview, and the panel
 * until the question asked when it closes is answered.
 */
const drafts = new Map<UID, EnvironmentVariable[]>();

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
    unsavedEnvironmentUids: getUnsavedEnvironments().map(({ uid }) => uid)
  };
};

/** Writes the edit of `environment` to the store when it can be saved, and says what came of it. */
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

/** Saves the edit of the environment on screen: the Save button and the save shortcut. */
export function saveGlobalEnvironmentOnScreen(): void {
  const environment = screen && getSelectedEnvironment();

  if (!environment) {
    return;
  }

  const status = saveDraft(environment);

  if (status === 'unchanged') {
    vscode.window.setStatusBarMessage('No changes to save', FEEDBACK_DURATION_MS);

    return;
  }

  if (status === 'invalid') {
    vscode.window.showErrorMessage('Please fix validation errors before saving');

    return;
  }

  vscode.window.setStatusBarMessage('Changes saved successfully', FEEDBACK_DURATION_MS);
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
      openEnvironmentsScreen(context);

      return;
    }

    // Read again: an environment may have been saved or deleted in another window meanwhile
    const refusedEnvironments = choice === 'Save'
      ? getUnsavedEnvironments().filter((environment) => saveDraft(environment) === 'invalid')
      : [];

    if (refusedEnvironments.length > 0) {
      vscode.window.showErrorMessage('Please fix validation errors before saving');
      selectedEnvironmentUid = refusedEnvironments[0].uid;
      openEnvironmentsScreen(context);

      return;
    }

    if (choice === 'Save') {
      vscode.window.setStatusBarMessage('Changes saved successfully', FEEDBACK_DURATION_MS);
    }
  }

  selectedEnvironmentUid = null;
  drafts.clear();
}

const sendState = (): void => {
  if (!screen) {
    return;
  }

  screen.webview.postMessage({
    channel: 'main:global-environments-state',
    state: readState()
  } satisfies GlobalEnvironmentsHostMessage);
};

/** An environment deleted here or in another window takes its unsaved edit with it. */
const dropDeletedDrafts = (): void => {
  const uids = globalEnvironmentsStore.getGlobalEnvironments().map(({ uid }) => uid);

  for (const uid of drafts.keys()) {
    if (!uids.includes(uid)) {
      drafts.delete(uid);
    }
  }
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

const askForEnvironmentName = (title: string, prompt: string, value?: string, uid?: UID): Thenable<string | undefined> => {
  const environments = globalEnvironmentsStore.getGlobalEnvironments();

  return vscode.window.showInputBox({
    title,
    prompt,
    value,
    validateInput: (name) => validateEnvironmentName(uid, name, environments)
  });
};

const activateEnvironment = (environmentUid: UID): void => {
  const environment = findEnvironment(environmentUid);

  // The store clears the active environment when it is given a uid it does not have
  if (!environment) {
    return;
  }

  globalEnvironmentsStore.selectGlobalEnvironment({ environmentUid });
  vscode.window.setStatusBarMessage(`Environment "${environment.name}" activated`, FEEDBACK_DURATION_MS);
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
  vscode.window.setStatusBarMessage('Global environment created!', FEEDBACK_DURATION_MS);
};

const renameEnvironment = async (panel: vscode.WebviewPanel, environmentUid: UID): Promise<void> => {
  const environment = findEnvironment(environmentUid);

  if (!environment) {
    return;
  }

  const name = await askForEnvironmentName('Rename Environment', 'Environment name', environment.name, environmentUid);

  if (!name || name === environment.name || screen !== panel) {
    return;
  }

  globalEnvironmentsStore.renameGlobalEnvironment({ environmentUid, name });
  vscode.window.setStatusBarMessage('Environment renamed!', FEEDBACK_DURATION_MS);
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
  vscode.window.setStatusBarMessage('Global environment copied', FEEDBACK_DURATION_MS);
};

const deleteEnvironment = async (panel: vscode.WebviewPanel, environmentUid: UID): Promise<void> => {
  const environment = findEnvironment(environmentUid);

  if (!environment) {
    return;
  }

  const choice = await vscode.window.showWarningMessage(
    `Delete "${environment.name}"?`,
    { modal: true, detail: 'The environment and its variables will be deleted. This cannot be undone.' },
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
  vscode.window.setStatusBarMessage('Environment deleted successfully', FEEDBACK_DURATION_MS);
};

const handleMessage = (panel: vscode.WebviewPanel, message: GlobalEnvironmentsScreenMessage): void => {
  switch (message.channel) {
    case 'global-environments:ready':
      sendState();
      break;

    // An unknown uid is harmless: the state sent back names an environment that exists.
    case 'global-environments:select-environment':
      selectedEnvironmentUid = message.environmentUid;
      sendState();
      break;

    // The screen already shows what it sent, so nothing goes back
    case 'global-environments:edit-variables':
      drafts.set(message.environmentUid, message.variables);
      break;

    case 'global-environments:save':
      saveGlobalEnvironmentOnScreen();
      break;

    case 'global-environments:activate-environment':
      activateEnvironment(message.environmentUid);
      break;

    case 'global-environments:create-environment':
      runPrompt(() => createEnvironment(panel))
        .catch(() => vscode.window.showErrorMessage('An error occurred while creating the environment'));
      break;

    case 'global-environments:rename-environment':
      runPrompt(() => renameEnvironment(panel, message.environmentUid));
      break;

    case 'global-environments:copy-environment':
      runPrompt(() => copyEnvironment(panel, message.environmentUid));
      break;

    case 'global-environments:delete-environment':
      runPrompt(() => deleteEnvironment(panel, message.environmentUid));
      break;

    case 'global-environments:reset': {
      const environment = getSelectedEnvironment();

      if (environment) {
        drafts.delete(environment.uid);
        sendState();
      }

      break;
    }
  }
};

export function openEnvironmentsScreen(context: vscode.ExtensionContext): void {
  // If already open in some tab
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
      dropDeletedDrafts();
      sendState();
    }),
    webview.onDidReceiveMessage((message: GlobalEnvironmentsScreenMessage) => {
      handleMessage(panel, message)
    })
  ];

  panel.onDidDispose(() => {
    screen = undefined;
    listeners.forEach((listener) => listener.dispose());
    handleUnsavedEdits(context);
  });
}
