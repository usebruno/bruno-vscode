import type * as vscode from 'vscode';
import type { NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';
import { getActiveGlobalEnvironment, getSelectedEnvironment, listEnvironments } from '../utils/environments';
import { findCollection } from '../utils/find-collection';
import { getChatToolApi } from '../utils/tool-api';

/** Matches `contributes.languageModelTools` in package.json. */
export const ENVIRONMENTS_TOOL = 'bruno_get_environments';

/** Matches the tool's `inputSchema` in package.json. */
interface EnvironmentsInput {
  collection?: string;
}

/**
 * Tells the editor's chat which environments the user sends with in Bruno, so a request an agent
 * runs elsewhere (the Bruno MCP takes an environment by name) uses the same one. Names only: a
 * variable's value never reaches the model from here, so nothing is asked of the user.
 */
export function registerEnvironmentsTool(context: vscode.ExtensionContext, sidebar: Pick<NativeSidebarViewProvider, 'listCollections'>): void {
  const api = getChatToolApi();
  if (!api) {
    return;
  }

  context.subscriptions.push(
    api.lm.registerTool<EnvironmentsInput>(
      ENVIRONMENTS_TOOL,
      {
        prepareInvocation: async () => ({ invocationMessage: 'Reading the environments selected in Bruno' }),
        invoke: async ({ input }) => {
          // The model writes the input and may ignore the schema's types, so the value is made a string here.
          const collections = input.collection
            ? [await findCollection(sidebar, String(input.collection))]
            : await sidebar.listCollections();
          const globalEnvironment = getActiveGlobalEnvironment();

          return new api.LanguageModelToolResult(
            [
              new api.LanguageModelTextPart(JSON.stringify({
                collections: await Promise.all(collections.map(async (collection) => {
                  const environments = await listEnvironments(collection);

                  return {
                    name: collection.name,
                    path: collection.uri.fsPath,
                    environments,
                    selectedEnvironment: getSelectedEnvironment(collection, environments) ?? null
                  };
                })),
                globalEnvironment: globalEnvironment
                  ? {
                    name: globalEnvironment.name,
                    variables: globalEnvironment.variables
                      .filter(({ name, enabled }) => name && enabled !== false)
                      .map(({ name }) => name)
                  }
                  : null
              }))
            ]
          );
        }
      }));
}
