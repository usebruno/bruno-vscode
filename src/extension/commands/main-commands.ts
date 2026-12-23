import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import type { UID } from '@bruno-types';
import { BrunoEditorProvider, setPendingVariablesMode } from '../editors/bruno-editor-provider';
import { resolveCollectionRoot } from '../utils/path';
import { openRunnerPanel } from '../panels/runner-panel';
import { openGlobalEnvironmentsScreen, runEnvironmentMenuAction, saveGlobalEnvironmentOnScreen } from '../panels/global-environments-panel';
import type { EnvironmentMenuAction } from '../panels/global-environments-panel';
import { openPreferencesPanel } from '../panels/preferences-panel';
import { openEnvironmentSettingsPanel } from '../panels/environment-settings-panel';
import { openExportCollectionPanel } from '../panels/export-collection-panel';
import { openGetStartedWalkthrough, openReleaseWalkthrough } from '../app/walkthrough';
import { getCollectionFormat } from '../utils/filesystem';
import { stateManager } from '../webview/state-manager';
import { isDirty, saveDraft } from '../editors/dirty-state-manager';

const { stringifyCollection } = require('@usebruno/filestore');

/**
 * Ensure the collection root file (collection.bru or opencollection.yml) exists.
 * If it doesn't, create a default one. Returns the path to the root file.
 */
const ensureCollectionRootFile = async (collectionRoot: string): Promise<string> => {
  try {
    const format = getCollectionFormat(collectionRoot);
    if (format === 'yml') {
      // For yml format, the root config is in opencollection.yml which must already exist
      // (getCollectionFormat would have thrown if it didn't)
      return path.join(collectionRoot, 'opencollection.yml');
    }
    // For bru format, check if collection.bru exists
    const collectionBruPath = path.join(collectionRoot, 'collection.bru');
    if (!fs.existsSync(collectionBruPath)) {
      const brunoJsonPath = path.join(collectionRoot, 'bruno.json');
      let collectionName = path.basename(collectionRoot);
      if (fs.existsSync(brunoJsonPath)) {
        try {
          const brunoConfig = JSON.parse(fs.readFileSync(brunoJsonPath, 'utf8'));
          collectionName = brunoConfig.name || collectionName;
        } catch (_) { /* use folder name */ }
      }
      const collectionRoot_ = { meta: { name: collectionName } };
      const brunoConfig = { version: '1', name: collectionName, type: 'collection' };
      const content = await stringifyCollection(collectionRoot_, brunoConfig, { format: 'bru' });
      fs.writeFileSync(collectionBruPath, content, 'utf8');
    }
    return collectionBruPath;
  } catch (_) {
    // Fallback: just return the collection.bru path (will be created with minimal content)
    const collectionBruPath = path.join(collectionRoot, 'collection.bru');
    if (!fs.existsSync(collectionBruPath)) {
      fs.writeFileSync(collectionBruPath, 'meta {\n  name: ' + path.basename(collectionRoot) + '\n}\n', 'utf8');
    }
    return collectionBruPath;
  }
};

function registerGlobalEnvironmentCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openGlobalEnvironments', () => {
      openGlobalEnvironmentsScreen(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.saveGlobalEnvironment', () => saveGlobalEnvironmentOnScreen())
  );

  // The right-click menu of a global environment's row: VS Code passes the row's `data-vscode-context`,
  // and nothing when the command is run some other way
  const runFromContextMenu = (action: EnvironmentMenuAction) => (data?: { environmentUid: UID }) => {
    if (data) {
      runEnvironmentMenuAction(action, data.environmentUid);
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.exportGlobalEnvironment', runFromContextMenu('export')),
    vscode.commands.registerCommand('bruno.renameGlobalEnvironment', runFromContextMenu('rename')),
    vscode.commands.registerCommand('bruno.copyGlobalEnvironment', runFromContextMenu('copy')),
    vscode.commands.registerCommand('bruno.deleteGlobalEnvironment', runFromContextMenu('delete'))
  );
}

function registerWalkthroughCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openGetStartedWalkthrough', () => openGetStartedWalkthrough(context)),
    vscode.commands.registerCommand('bruno.openReleaseWalkthrough', () => openReleaseWalkthrough(context))
  );
}

export function registerMainCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.switchFileEditor', async () => {
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor && (activeEditor.document.uri.fsPath.endsWith('.bru') || activeEditor.document.uri.fsPath.endsWith('.yml'))) {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        await vscode.commands.executeCommand(
          'vscode.openWith',
          activeEditor.document.uri,
          BrunoEditorProvider.viewType
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.closeEditor', async () => {
      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (!activeTab || !(activeTab.input instanceof vscode.TabInputCustom)) {
        return;
      }
      const uri = activeTab.input.uri;

      if (isDirty(uri.fsPath)) {
        const choice = await vscode.window.showWarningMessage(
          `Do you want to save the changes you made to ${path.basename(uri.fsPath)}?`,
          { modal: true, detail: "Your changes will be lost if you don't save them." },
          'Save',
          "Don't Save"
        );
        if (!choice) {
          return;
        }

        if (choice === "Don't Save") {
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          return;
        }

        if (!(await saveDraft(uri.fsPath))) {
          return;
        }
      }

      await vscode.window.tabGroups.close(activeTab);
    })
  );

  // Switch from Bruno editor to text editor
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.switchToTextEditor', async () => {
      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (activeTab && activeTab.input instanceof vscode.TabInputCustom) {
        const uri = activeTab.input.uri;
        if (uri.fsPath.endsWith('.bru') || uri.fsPath.endsWith('.yml')) {
          let discardDraft = false;

          if (isDirty(uri.fsPath)) {
            const choice = await vscode.window.showWarningMessage(
              `Do you want to save the changes you made to ${path.basename(uri.fsPath)}?`,
              { modal: true, detail: "Your changes will be lost if you don't save them." },
              'Save',
              "Don't Save"
            );
            if (!choice) {
              return;
            }

            if (choice === 'Save') {
              // Keep the editor open with its draft if Bruno could not save it
              if (!(await saveDraft(uri.fsPath))) {
                return;
              }
            } else {
              discardDraft = true;
            }
          }

          if (discardDraft) {
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          } else if (!(await vscode.window.tabGroups.close(activeTab))) {
            return;
          }
          await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.runCollection', async (uri: vscode.Uri, folderUid?: string) => {
      if (!uri) {
        vscode.window.showWarningMessage('No folder selected');
        return;
      }

      const fsPath = uri.fsPath;
      let targetPath = fsPath;

      if (fsPath.endsWith('.bru') || fsPath.endsWith('.yml')) {
        targetPath = path.dirname(fsPath);
      }

      const collectionRoot = resolveCollectionRoot(targetPath);

      if (!collectionRoot) {
        vscode.window.showWarningMessage('No Bruno collection found in this folder');
        return;
      }

      await openRunnerPanel(context, collectionRoot, targetPath, folderUid);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openSettings', async (uri: vscode.Uri) => {
      if (!uri) {
        vscode.window.showWarningMessage('No folder selected');
        return;
      }

      const fsPath = uri.fsPath;
      const collectionRoot = resolveCollectionRoot(fsPath) || fsPath;
      const collectionRootFile = await ensureCollectionRootFile(collectionRoot);

      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(collectionRootFile),
        BrunoEditorProvider.viewType
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openVariables', async (uri: vscode.Uri) => {
      if (!uri) {
        vscode.window.showWarningMessage('No folder selected');
        return;
      }

      const fsPath = uri.fsPath;
      const collectionRoot = resolveCollectionRoot(fsPath) || fsPath;
      const collectionRootFile = await ensureCollectionRootFile(collectionRoot);

      setPendingVariablesMode(collectionRootFile, collectionRoot);

      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(collectionRootFile),
        BrunoEditorProvider.viewType
      );
    })
  );

  registerGlobalEnvironmentCommands(context);

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openPreferences', async () => {
      await openPreferencesPanel(context);
    })
  );

  registerWalkthroughCommands(context);

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openEnvironmentSettings', async (uri: vscode.Uri) => {
      if (!uri) {
        vscode.window.showWarningMessage('No folder selected');
        return;
      }

      const fsPath = uri.fsPath;
      const collectionRoot = resolveCollectionRoot(fsPath);

      if (!collectionRoot) {
        vscode.window.showWarningMessage('No Bruno collection found');
        return;
      }

      await openEnvironmentSettingsPanel(context, collectionRoot);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.openExportCollection', async (
      collectionUid: string,
      collectionPath: string
    ) => {
      await openExportCollectionPanel(context, collectionUid, collectionPath);
    })
  );

  // which conflicts with Bruno's IPC-based save mechanism
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.saveFromEditor', () => {
      const activeWebview = stateManager.lastActiveEditorWebview;
      if (activeWebview) {
        stateManager.sendTo(activeWebview, 'main:trigger-save');
      }
    })
  );
}
