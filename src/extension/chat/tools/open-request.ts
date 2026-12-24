import * as vscode from 'vscode';
import { BrunoEditorProvider } from '../../editors/bruno-editor-provider';
import type { Entity, NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';
import { findRequest } from '../utils/find-request';
import { getChatToolApi } from '../utils/tool-api';

/** Matches `contributes.languageModelTools` in package.json. */
export const OPEN_REQUEST_TOOL = 'bruno_open_request';

/** More tabs than this in one go would bury the ones the user had open. Matches `maxItems` in package.json. */
const MAX_REQUESTS = 10;

/** Matches the tool's `inputSchema` in package.json. */
interface OpenRequestInput {
  collection: string;
  requests: string[];
}

type Sidebar = Pick<NativeSidebarViewProvider, 'listCollections' | 'findRequestEntity'>;

/**
 * The requests a call names, each once, in the order given.
 */
async function findRequests(sidebar: Sidebar, input: OpenRequestInput): Promise<Entity[]> {
  // The input is the model's: the schema names the types, and nothing holds the model to them.
  const paths = [input.requests ?? []].flat().map(String);
  if (paths.length > MAX_REQUESTS) {
    throw new Error(`At most ${MAX_REQUESTS} requests open at once: pass the ones the user will want first`);
  }

  // An empty list is looked up as one empty path, so the model gets findRequest's error saying what to pass.
  const found = await Promise.allSettled(
    (paths.length > 0 ? paths : [''])
      .map((path) => findRequest(sidebar, String(input.collection ?? ''), path))
  );
  const failures = found.flatMap(
    (result) => (result.status === 'rejected'
      ? [String(result.reason?.message ?? result.reason)]
      : [])
  );

  if (failures.length) {
    throw new Error([...new Set(failures)].join('\n'));
  }

  const requests = found.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));

  return requests.filter((request, index) => {
    return requests.findIndex(({ uri }) => uri.toString() === request.uri.toString()) === index;
  });
}

/**
 * Lets the editor's chat offer requests of a sidebar collection to the user in Bruno's request
 * editor, for example the ones an agent has just created or changed. The user is asked in the chat first.
 */
export function registerOpenRequestTool(context: vscode.ExtensionContext, sidebar: Sidebar): void {
  const api = getChatToolApi();
  if (!api) {
    return;
  }

  context.subscriptions.push(
    api.lm.registerTool<OpenRequestInput>(
      OPEN_REQUEST_TOOL,
      {
        // Opening takes over the editor area, so it is the user's choice, made in the chat.
        prepareInvocation: async ({ input }) => {
          // A call that names no request has nothing to offer; `invoke` tells the model why.
          const requests = await findRequests(sidebar, input).catch(() => undefined);
          if (!requests) {
            return undefined;
          }

          const [first] = requests;
          const names = requests.map(({ label }) => `"${label}"`);

          return requests.length === 1
            ? {
              invocationMessage: `Opening ${names[0]} in Bruno`,
              confirmationMessages: {
                title: 'Open this request in Bruno?',
                message: new vscode.MarkdownString().appendText(`${names[0]} in the collection "${first.collection.name}"`)
              }
            }
            : {
              invocationMessage: `Opening ${requests.length} requests in Bruno`,
              confirmationMessages: {
                title: `Open these ${requests.length} requests in Bruno?`,
                message: new vscode.MarkdownString().appendText(`In the collection "${first.collection.name}":\n${names.join('\n')}`)
              }
            };
        },
        invoke: async ({ input }) => {
          const requests = await findRequests(sidebar, input);

          // Each gets a tab of its own: a preview tab would be taken over by the next one.
          for (const { uri } of requests) {
            await vscode.commands.executeCommand('vscode.openWith', uri, BrunoEditorProvider.viewType, { preview: false });
          }

          const [first] = requests;
          const names = requests.map(({ label }) => `"${label}"`).join(', ');
          if (requests.length === 1) {
            return new api.LanguageModelToolResult(
              [new api.LanguageModelTextPart(`Opened ${names} in the Bruno request editor`)]
            );
          }

          // The model lists the one the user will want first at the front, and the last one opened is the one in front.
          await vscode.commands.executeCommand('vscode.openWith', first.uri, BrunoEditorProvider.viewType, { preview: false });

          return new api.LanguageModelToolResult(
            [new api.LanguageModelTextPart(`Opened ${requests.length} requests in the Bruno request editor, with "${first.label}" in front: ${names}`)]
          );
        }
      }));
}
