import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { CollectionRoot, Entity } from '../../views/NativeSidebarViewProvider';
import type { ChatToolApi } from '../utils/tool-api';
import { OPEN_REQUEST_TOOL, registerOpenRequestTool } from './open-request';

vi.mock('../../editors/bruno-editor-provider', () => ({ BrunoEditorProvider: { viewType: 'bruno.requestEditor' } }));

type OpenRequestTool = Parameters<ChatToolApi['lm']['registerTool']>[1];

const api = vscode as unknown as { lm?: unknown; LanguageModelToolResult?: unknown; LanguageModelTextPart?: unknown };
const token = {} as vscode.CancellationToken;

class LanguageModelTextPart {
  constructor(public value: string) {}
}

class LanguageModelToolResult {
  constructor(public content: unknown[]) {}
}

const payments = { name: 'Payments', uri: vscode.Uri.file('/apis/payments'), format: 'bru' } as unknown as CollectionRoot;

/**
 * An editor whose chat takes tools from extensions, with Payments in the sidebar holding `requests`
 * (name by file path); returns the tool it is given.
 */
function registerInChatEditor(requests: Record<string, string> = {}): OpenRequestTool {
  const registerTool = vi.fn().mockReturnValue({ dispose: vi.fn() });
  Object.assign(api, { lm: { registerTool }, LanguageModelToolResult, LanguageModelTextPart });

  registerOpenRequestTool({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
    listCollections: async () => [payments],
    findRequestEntity: async (uri) => {
      const label = requests[uri.path];

      return label === undefined ? undefined : { label, uri, collection: payments } as unknown as Entity;
    }
  });
  expect(registerTool).toHaveBeenCalledWith(OPEN_REQUEST_TOOL, expect.anything());

  return registerTool.mock.calls[0]?.[1];
}

afterEach(() => {
  delete api.lm;
  delete api.LanguageModelToolResult;
  delete api.LanguageModelTextPart;
  vi.clearAllMocks();
});

describe('the open request chat tool', () => {
  it('is not registered in an editor whose chat takes no tools from extensions', () => {
    const subscriptions: vscode.Disposable[] = [];

    registerOpenRequestTool(
      { subscriptions } as unknown as vscode.ExtensionContext,
      { listCollections: vi.fn(), findRequestEntity: vi.fn() }
    );

    expect(subscriptions).toEqual([]);
  });

  const REQUESTS = {
    '/apis/payments/refunds/create-refund.bru': 'Create Refund',
    '/apis/payments/refunds/get-refund.bru': 'Get Refund',
    '/apis/payments/health.bru': 'Health'
  };
  const NO_REQUEST = (path: string) => `No request at "${path}" in the collection "Payments". Pass the request file's path inside the collection folder, for example users/get-user.bru`;

  it('asks the user in the chat, naming the request and its collection', async () => {
    const tool = registerInChatEditor(REQUESTS);

    const prepared = await tool.prepareInvocation({
      input: { collection: 'payments', requests: ['refunds/create-refund.bru'] }
    });

    expect(prepared?.invocationMessage).toBe('Opening "Create Refund" in Bruno');
    expect(prepared?.confirmationMessages?.title).toBe('Open this request in Bruno?');
    expect(prepared?.confirmationMessages?.message.value).toBe('"Create Refund" in the collection "Payments"');
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('asks once for several requests, listing them', async () => {
    const tool = registerInChatEditor(REQUESTS);

    const prepared = await tool.prepareInvocation({
      input: {
        collection: 'payments',
        requests: ['refunds/create-refund.bru', 'health.bru', 'refunds/get-refund.bru']
      }
    });

    expect(prepared?.invocationMessage).toBe('Opening 3 requests in Bruno');
    expect(prepared?.confirmationMessages?.title).toBe('Open these 3 requests in Bruno?');
    expect(prepared?.confirmationMessages?.message.value).toBe(
      'In the collection "Payments":\n"Create Refund"\n"Health"\n"Get Refund"'
    );
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('opens the request in the Bruno editor once the user agreed', async () => {
    const tool = registerInChatEditor(REQUESTS);

    const result = await tool.invoke(
      { input: { collection: '/apis/payments', requests: ['refunds\\create-refund.bru'] } },
      token
    );

    expect(vi.mocked(vscode.commands.executeCommand).mock.calls).toEqual([
      [
        'vscode.openWith',
        expect.objectContaining({ path: '/apis/payments/refunds/create-refund.bru' }),
        'bruno.requestEditor',
        { preview: false }
      ]
    ]);
    expect(result.content).toEqual([new LanguageModelTextPart('Opened "Create Refund" in the Bruno request editor')]);
  });

  it('opens several requests in tabs of their own, each once, and leaves the first in front', async () => {
    const tool = registerInChatEditor(REQUESTS);

    const result = await tool.invoke(
      {
        input: {
          collection: 'Payments',
          requests: ['health.bru', 'refunds/create-refund.bru', 'refunds\\create-refund.bru']
        }
      },
      token
    );
    const opened = vi.mocked(vscode.commands.executeCommand).mock.calls
      .map(([, uri, , options]) => [(uri as vscode.Uri).path, options]);

    expect(opened).toEqual([
      ['/apis/payments/health.bru', { preview: false }],
      ['/apis/payments/refunds/create-refund.bru', { preview: false }],
      ['/apis/payments/health.bru', { preview: false }]
    ]);
    expect(result.content).toEqual([
      new LanguageModelTextPart('Opened 2 requests in the Bruno request editor, with "Health" in front: "Health", "Create Refund"')
    ]);
  });

  it('takes a lone path given in place of the list', async () => {
    const tool = registerInChatEditor(REQUESTS);

    const result = await tool.invoke({ input: { collection: 'Payments', requests: 'health.bru' } }, token);

    expect(result.content).toEqual([new LanguageModelTextPart('Opened "Health" in the Bruno request editor')]);
  });

  it.each([
    [
      { collection: 'Orders', requests: ['list.bru', 'get.bru'] },
      'No collection "Orders" in the Bruno sidebar. It has: Payments'
    ],
    [
      { collection: 'Payments', requests: ['gone.bru'] },
      NO_REQUEST('gone.bru')
    ],
    [
      { collection: 'Payments', requests: ['health.bru', 'gone.bru', 'lost.bru'] },
      `${NO_REQUEST('gone.bru')}\n${NO_REQUEST('lost.bru')}`
    ],
    [
      { collection: 'Payments', requests: [] },
      NO_REQUEST('')
    ],
    [
      { collection: 'Payments' },
      NO_REQUEST('')
    ],
    [
      { collection: 'Payments', requests: Array.from({ length: 11 }, () => 'health.bru') },
      'At most 10 requests open at once: pass the ones the user will want first'
    ]
  ])('asks nothing and opens nothing for %j', async (input, message) => {
    const tool = registerInChatEditor(REQUESTS);

    expect(await tool.prepareInvocation({ input })).toBeUndefined();
    await expect(tool.invoke({ input }, token)).rejects.toThrow(message);
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });
});
