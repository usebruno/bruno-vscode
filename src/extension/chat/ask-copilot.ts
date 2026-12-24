import * as vscode from 'vscode';
import { BrunoEditorProvider } from '../editors/bruno-editor-provider';
import type { Entity, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';

/** Matches `contributes.commands` in package.json. */
export const ASK_COPILOT_COMMAND = 'bruno.askCopilot';

/** The editor's own command that opens its chat; absent in an editor without one. */
const OPEN_CHAT_COMMAND = 'workbench.action.chat.open';

interface Question extends vscode.QuickPickItem {
  /** Put in the chat's input, for the user to change or send. */
  prompt: string;
  /** Set where the answer changes the request's file */
  mode?: 'agent';
}

const QUESTIONS: Question[] = [
  {
    label: 'Write tests',
    detail: 'Tests for the status and the response, added to the request',
    prompt: 'Write tests for this Bruno request: the status code and the parts of the response that matter. Add them to the request\'s tests. Where an expected value comes from a variable, read it in the test with bru.interpolate("{{name}}"): {{name}} written in a script stays as it is, and a secret\'s value does not belong in the file.',
    mode: 'agent'
  },
  {
    label: 'Explain',
    detail: 'What the request sends and what its scripts and tests do',
    prompt: 'Explain what this Bruno request does: its URL, parameters, headers, auth, body, scripts and tests.'
  },
  {
    label: 'Document',
    detail: 'Documentation written into the request\'s docs',
    prompt: 'Write documentation for this Bruno request and save it in the request\'s docs.',
    mode: 'agent'
  },
  {
    label: 'Ask something else',
    detail: 'Open the chat with the request attached',
    prompt: ''
  }
];

function getActiveRequestEditorUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;

  return (
    input instanceof vscode.TabInputCustom && input.viewType === BrunoEditorProvider.viewType
      ? input.uri
      : undefined
  );
}

/**
 * Opens the editor's chat on a request of a sidebar collection.
 */
async function askCopilot(sidebar: Pick<NativeSidebarViewProvider, 'findRequestEntity'>, item: Entity | vscode.Uri | undefined): Promise<void> {
  // A sidebar row's menu passes the row; the editor title and the command palette mean the request in the active editor.
  const uri = item && 'uri' in item ? item.uri : getActiveRequestEditorUri();
  const request = uri && await sidebar.findRequestEntity(uri);
  if (!request) {
    void vscode.window.showInformationMessage('Ask Copilot works on a request of a collection in the Bruno sidebar: open one, or pick it there.');

    return;
  }

  if (!(await vscode.commands.getCommands(true)).includes(OPEN_CHAT_COMMAND)) {
    void vscode.window.showInformationMessage('This editor has no chat to ask in.');

    return;
  }

  const question = await vscode.window.showQuickPick(QUESTIONS, {
    title: `Ask Copilot about "${request.label}"`,
    placeHolder: 'What do you want to ask?'
  });
  if (!question) {
    return;
  }

  // The pick outlives the request: nothing is asked about one deleted or moved meanwhile.
  if (!(await sidebar.findRequestEntity(request.uri))) {
    void vscode.window.showWarningMessage(`"${request.label}" is no longer in the collection.`);

    return;
  }

  await vscode.commands.executeCommand(OPEN_CHAT_COMMAND, {
    query: question.prompt,
    isPartialQuery: true,
    attachFiles: [request.uri],
    ...(question.mode ? { mode: question.mode } : {})
  });
}

export function registerAskCopilot(context: vscode.ExtensionContext, sidebar: Pick<NativeSidebarViewProvider, 'findRequestEntity'>): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      ASK_COPILOT_COMMAND,
      async (item?: Entity | vscode.Uri) => {
        try {
          await askCopilot(sidebar, item);
        } catch (err) {
          vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
      }
    )
  );
}
