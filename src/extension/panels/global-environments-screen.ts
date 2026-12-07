import * as vscode from 'vscode';
import type { GlobalEnvironmentsHostMessage, GlobalEnvironmentsScreenMessage, GlobalEnvironmentsScreenState, UID } from '@bruno-types';
import { globalEnvironmentsStore } from '../store/global-environments';
import { resolveSelectedEnvironment } from '../utils/environment-draft';
import { WebviewHelper } from '../webview/helper';

/**
 * The Global environments screen as a light webview. The host holds everything the screen shows
 * and sends it whole, so the webview is not retained while hidden: it is rebuilt from here each
 * time it comes back and says it is ready.
 */

let screen: vscode.WebviewPanel | undefined;
/** The environment picked in the list, kept here so it outlives a rebuilt webview. */
let selectedEnvironmentUid: UID | null = null;

const readState = (): GlobalEnvironmentsScreenState => {
  const environments = globalEnvironmentsStore.getGlobalEnvironments();
  const activeEnvironmentUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();
  const selectedEnvironment = resolveSelectedEnvironment(environments, selectedEnvironmentUid, activeEnvironmentUid);

  return {
    environments,
    activeEnvironmentUid,
    selectedEnvironmentUid: selectedEnvironment ? selectedEnvironment.uid : null
  };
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
      }
    })
  ];

  panel.onDidDispose(() => {
    screen = undefined;
    selectedEnvironmentUid = null;
    listeners.forEach((listener) => listener.dispose());
  });
}
