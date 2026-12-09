import * as vscode from 'vscode';
import type { EnvironmentVariable, GlobalEnvironmentsHostMessage, GlobalEnvironmentsScreenMessage, GlobalEnvironmentsScreenState, UID } from '@bruno-types';
import { globalEnvironmentsStore } from '../store/global-environments';
import { prepareDraftSave, resolveSelectedEnvironment } from '../utils/environment-draft';
import { WebviewHelper } from '../webview/helper';

/**
 * The Global environments screen as a light webview. The host holds everything the screen shows
 * and sends it whole, so the webview is not retained while hidden: it is rebuilt from here each
 * time it comes back and says it is ready.
 */

let screen: vscode.WebviewPanel | undefined;
/** The environment picked in the list, kept here so it outlives a rebuilt webview. */
let selectedEnvironmentUid: UID | null = null;

const FEEDBACK_DURATION_MS = 3000;

/** Unsaved edits of each environment's variables. They outlive a rebuilt webview, not the panel. */
const drafts = new Map<UID, EnvironmentVariable[]>();

const getSelectedEnvironment = () => {
  return resolveSelectedEnvironment(
    globalEnvironmentsStore.getGlobalEnvironments(),
    selectedEnvironmentUid,
    globalEnvironmentsStore.getActiveGlobalEnvironmentUid()
  );
};

const readState = (): GlobalEnvironmentsScreenState => {
  const selectedEnvironment = getSelectedEnvironment();

  return {
    environments: globalEnvironmentsStore.getGlobalEnvironments(),
    activeEnvironmentUid: globalEnvironmentsStore.getActiveGlobalEnvironmentUid(),
    selectedEnvironmentUid: selectedEnvironment ? selectedEnvironment.uid : null,
    draft: selectedEnvironment ? drafts.get(selectedEnvironment.uid) ?? null : null
  };
};

/** Saves the edit of the environment on screen: the Save button and the save shortcut. */
export function saveGlobalEnvironmentOnScreen(): void {
  const environment = screen && getSelectedEnvironment();

  if (!environment) {
    return;
  }

  const draft = prepareDraftSave(
    drafts.get(environment.uid) ?? environment.variables,
    environment
  );

  if (draft.status === 'unchanged') {
    vscode.window.setStatusBarMessage('No changes to save', FEEDBACK_DURATION_MS);

    return;
  }

  if (draft.status === 'invalid') {
    vscode.window.showErrorMessage('Please fix validation errors before saving');

    return;
  }

  // The draft goes first: the store's change event sends the state
  drafts.delete(environment.uid);
  globalEnvironmentsStore.saveGlobalEnvironment({
    environmentUid: environment.uid,
    variables: draft.variables
  });

  vscode.window.setStatusBarMessage('Changes saved successfully', FEEDBACK_DURATION_MS);
}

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

  const sendState = (): void => {
    const message: GlobalEnvironmentsHostMessage = { channel: 'main:global-environments-state', state: readState() };

    webview.postMessage(message);
  };

  const listeners = [
    globalEnvironmentsStore.onDidChange(sendState),
    webview.onDidReceiveMessage((message: GlobalEnvironmentsScreenMessage) => {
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

        case 'global-environments:reset': {
          const environment = getSelectedEnvironment();

          if (environment) {
            drafts.delete(environment.uid);
            sendState();
          }

          break;
        }
      }
    })
  ];

  panel.onDidDispose(() => {
    screen = undefined;
    selectedEnvironmentUid = null;
    drafts.clear();
    listeners.forEach((listener) => listener.dispose());
  });
}
