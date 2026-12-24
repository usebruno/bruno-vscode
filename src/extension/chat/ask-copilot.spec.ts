import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { Entity } from '../views/NativeSidebarViewProvider';
import { ASK_COPILOT_COMMAND, registerAskCopilot } from './ask-copilot';

vi.mock('../editors/bruno-editor-provider', () => ({ BrunoEditorProvider: { viewType: 'bruno.requestEditor' } }));

const window = vscode.window as unknown as { showQuickPick: ReturnType<typeof vi.fn>; tabGroups?: unknown };
const commands = vscode.commands as unknown as { getCommands?: unknown };

const OPEN_CHAT = 'workbench.action.chat.open';
const NOT_A_REQUEST = 'Ask Copilot works on a request of a collection in the Bruno sidebar: open one, or pick it there.';
const refund = vscode.Uri.file('/apis/payments/refunds/create-refund.bru');

/** The requests the sidebar knows, by file path; emptied by a test whose request goes away. */
let requests: Record<string, string>;

/** The command as registered, with `activeEditor` in front. */
function registerWith(activeEditor?: vscode.TabInputCustom): (item?: unknown) => Promise<void> {
  window.tabGroups = { activeTabGroup: { activeTab: activeEditor && { input: activeEditor } } };

  registerAskCopilot({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
    findRequestEntity: async (uri) => {
      const label = requests[uri.path];

      return label === undefined ? undefined : { label, uri } as unknown as Entity;
    }
  });
  const [id, handler] = vi.mocked(vscode.commands.registerCommand).mock.calls.at(-1)!;
  expect(id).toBe(ASK_COPILOT_COMMAND);

  return handler;
}

const pick = (label: string) => window.showQuickPick.mockImplementationOnce(
  async (items: vscode.QuickPickItem[]) => items.find((item) => item.label === label)
);

beforeEach(() => {
  vi.clearAllMocks();
  requests = { [refund.path]: 'Create Refund' };
  window.showQuickPick = vi.fn().mockResolvedValue(undefined);
  commands.getCommands = vi.fn().mockResolvedValue([OPEN_CHAT]);
});

afterEach(() => {
  delete window.tabGroups;
  delete commands.getCommands;
});

describe('Ask Copilot', () => {
  it('asks what to ask about the request of a sidebar row, by name', async () => {
    await registerWith()({ uri: refund });

    expect(window.showQuickPick).toHaveBeenCalledWith(
      [
        expect.objectContaining({ label: 'Write tests' }),
        expect.objectContaining({ label: 'Explain' }),
        expect.objectContaining({ label: 'Document' }),
        expect.objectContaining({ label: 'Ask something else' })
      ],
      { title: 'Ask Copilot about "Create Refund"', placeHolder: 'What do you want to ask?' }
    );
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('opens the chat as an agent with the request attached and the question left to send', async () => {
    pick('Write tests');

    await registerWith()({ uri: refund });

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(OPEN_CHAT, {
      query: 'Write tests for this Bruno request: the status code and the parts of the response that matter. Add them to the request\'s tests. Where an expected value comes from a variable, read it in the test with bru.interpolate("{{name}}"): {{name}} written in a script stays as it is, and a secret\'s value does not belong in the file.',
      isPartialQuery: true,
      attachFiles: [refund],
      mode: 'agent'
    });
  });

  it('leaves the chat\'s mode alone for a question that changes nothing', async () => {
    pick('Ask something else');

    await registerWith()({ uri: refund });

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      OPEN_CHAT,
      { query: '', isPartialQuery: true, attachFiles: [refund] }
    );
  });

  it('takes the request in the active Bruno editor when run from the editor title or the palette', async () => {
    pick('Explain');

    // The editor title passes the file's URI, which is not a sidebar row.
    await registerWith(new vscode.TabInputCustom(refund, 'bruno.requestEditor'))(refund);

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      OPEN_CHAT,
      expect.objectContaining({ attachFiles: [refund] })
    );
  });

  it.each([
    ['nothing is open', undefined, undefined],
    ['another editor is in front', new vscode.TabInputCustom(refund, 'some.otherEditor'), undefined],
    ['the row is not a request', undefined, { uri: vscode.Uri.file('/apis/payments/refunds') }]
  ])('says what it works on when %s', async (_case, activeEditor, item) => {
    await registerWith(activeEditor)(item);

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(NOT_A_REQUEST);
    expect(window.showQuickPick).not.toHaveBeenCalled();
  });

  it('says so in an editor without a chat', async () => {
    vi.mocked(commands.getCommands as () => Promise<string[]>).mockResolvedValue([]);

    await registerWith()({ uri: refund });

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('This editor has no chat to ask in.');
    expect(window.showQuickPick).not.toHaveBeenCalled();
  });

  it('opens nothing for a request deleted while the question was being picked', async () => {
    window.showQuickPick.mockImplementationOnce(async (items: vscode.QuickPickItem[]) => {
      requests = {};

      return items[0];
    });

    await registerWith()({ uri: refund });

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('"Create Refund" is no longer in the collection.');
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });
});
