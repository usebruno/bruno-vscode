import * as vscode from 'vscode';
import type { OpenedCollections } from '../../store/opened-collections';
import { basename, isSameDir } from '../../utils/file';
import { findCollectionConfig } from '../../views/NativeSidebarViewProvider';
import type { Entity, NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';
import { findCollection } from '../utils/find-collection';
import { getChatToolApi } from '../utils/tool-api';

/** Matches `contributes.languageModelTools` in package.json. */
export const SHOW_COLLECTION_TOOL = 'bruno_show_collection';

/** Matches the tool's `inputSchema` in package.json. */
interface ShowCollectionInput {
  collection: string;
}

/** The collection a call names: one the sidebar shows already, or a collection folder it does not show yet. */
interface Target {
  uri: vscode.Uri;
  name: string;
  isShown: boolean;
}

type Sidebar = Pick<NativeSidebarViewProvider, 'listCollections' | 'findRootEntity' | 'refresh'>;

/** Throws, with what the model can pass instead, when `wanted` names no collection the sidebar shows or could show. */
async function findTarget(sidebar: Sidebar, collection: string): Promise<Target> {
  try {
    const { uri, name } = await findCollection(sidebar, collection);

    return { uri, name, isShown: true };
  } catch (error) {
    // Not in the sidebar under that name or path: it may still be the folder of a collection.
    const uri = vscode.Uri.file(collection);
    if (!collection || !(await findCollectionConfig(uri))) {
      throw error;
    }

    const root = await sidebar.findRootEntity(uri);
    if (root && !isSameDir(root.uri, uri)) {
      // The tree hides a collection nested in another, so this one would be stored and never shown.
      throw new Error(`"${basename(uri)}" is inside the collection "${root.label}", which the Bruno sidebar already shows`);
    }

    return { uri, name: root ? String(root.label) : basename(uri), isShown: root !== undefined };
  }
}

/**
 * Lets the editor's chat put a collection in front of the user in the sidebar. An agent creates
 * collections wherever it likes, and the sidebar only finds the ones inside the workspace folders
 * by itself: one created elsewhere is added here, as the user's Open Collection does.
 */
export function registerShowCollectionTool(
  context: vscode.ExtensionContext,
  sidebar: Sidebar,
  treeView: Pick<vscode.TreeView<Entity>, 'reveal'>,
  openedCollections: Pick<OpenedCollections, 'add'>
): void {
  const api = getChatToolApi();
  if (!api) {
    return;
  }

  context.subscriptions.push(
    api.lm.registerTool<ShowCollectionInput>(
      SHOW_COLLECTION_TOOL,
      {
        prepareInvocation: async ({ input }) => {
          // A call that names no collection has nothing to show; `invoke` tells the model why.
          // The input is the model's: the schema names the types, and nothing holds the model to them.
          const target = await findTarget(sidebar, String(input.collection ?? '')).catch(() => undefined);
          if (!target) {
            return undefined;
          }

          // Selecting a row the sidebar has is not worth a question; listing a folder in it from now on is.
          return target.isShown
            ? { invocationMessage: `Showing "${target.name}" in the Bruno sidebar` }
            : {
              invocationMessage: `Adding "${target.name}" to the Bruno sidebar`,
              confirmationMessages: {
                title: 'Add this collection to the Bruno sidebar?',
                message: new vscode.MarkdownString().appendText(`"${target.name}" at ${target.uri.fsPath}`)
              }
            };
        },
        invoke: async ({ input }) => {
          const { uri, isShown } = await findTarget(sidebar, String(input.collection ?? ''));

          // Inside a workspace folder the scan finds it on its own; elsewhere it has to be remembered.
          if (!isShown && !vscode.workspace.getWorkspaceFolder(uri)) {
            await openedCollections.add(uri);
          }

          // Rescan now rather than after the debounce, so the collection is there to select.
          sidebar.refresh();
          const root = await sidebar.findRootEntity(uri);
          if (!root) {
            throw new Error(`Bruno could not read the collection at ${uri.fsPath}`);
          }

          // The chat keeps the focus: the user is typing there.
          await treeView.reveal(root, { select: true, focus: false, expand: true });

          return new api.LanguageModelToolResult([
            new api.LanguageModelTextPart(isShown
              ? `"${root.label}" is in the Bruno sidebar, and is selected there now`
              : `Added "${root.label}" to the Bruno sidebar. Requests written to ${uri.fsPath} appear there by themselves`)
          ]);
        }
      }
    )
  );
}
