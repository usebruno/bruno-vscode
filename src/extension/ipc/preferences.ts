
import * as vscode from 'vscode';
import { registerHandler, registerEventListener, emit, sendToWebview, broadcastToAllWebviews } from './handlers';
import { getPreferences, savePreferences } from '../store/preferences';
import { refreshSystemProxySnapshot, setSystemProxySnapshotListener } from './network/proxy-utils';
import { toSystemProxyDisplay } from './system-proxy-display';
import { globalEnvironmentsStore } from '../store/global-environments';

const registerPreferencesIpc = (): void => {
  setSystemProxySnapshotListener((config) => {
    broadcastToAllWebviews('main:load-system-proxy-env', toSystemProxyDisplay(config));
  });
  registerHandler('renderer:ready', async () => {
    const preferences = getPreferences();
    sendToWebview('main:load-preferences', preferences);

    // System proxy information is global, and OS discovery may take time.
    // Don't delay renderer readiness or use the transient IPC context after awaiting.
    const pending = refreshSystemProxySnapshot();
    if (pending) {
      sendToWebview('main:load-system-proxy-env', { ...toSystemProxyDisplay(pending), pacConfigured: undefined });
    }

    try {
      const globalEnvironments = globalEnvironmentsStore.getGlobalEnvironments();
      let activeGlobalEnvironmentUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();

      const activeEnvExists = globalEnvironments?.find(
        (env: { uid?: string }) => env?.uid === activeGlobalEnvironmentUid
      );
      activeGlobalEnvironmentUid = activeEnvExists ? activeGlobalEnvironmentUid : null;

      sendToWebview('main:load-global-environments', {
        globalEnvironments,
        activeGlobalEnvironmentUid
      });
    } catch (error) {
      console.error('Error occurred while fetching global environments!');
      console.error(error);
    }

    emit('main:renderer-ready');

    return { success: true };
  });

  registerEventListener('main:open-preferences', () => {
    sendToWebview('main:open-preferences', {});
  });

  registerHandler('renderer:save-preferences', async (args) => {
    const [preferences] = args as [unknown];
    try {
      await savePreferences(preferences as Record<string, unknown>);
      // Keep every open webview (sidebar, editors, panels) in sync with the saved preferences
      broadcastToAllWebviews('main:load-preferences', getPreferences());
      return { success: true };
    } catch (error) {
      throw error;
    }
  });

  registerHandler('renderer:get-app-info', async () => {
    const extension = vscode.extensions.getExtension('bruno-api-client.bruno');
    return {
      version: extension?.packageJSON?.version ?? null,
      vscodeVersion: vscode.version,
      appName: vscode.env.appName,
      platform: process.platform,
      arch: process.arch
    };
  });

  // Note: VS Code manages its own theme, so we just acknowledge the change
  registerEventListener('renderer:theme-change', (theme: unknown) => {
    // In VS Code, theme changes are managed by VS Code itself
    // We can optionally store the preference for the webview
  });
};

export default registerPreferencesIpc;
