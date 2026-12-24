import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { sendRequestFromEditor } from '../../editors/bruno-editor-provider';
import { isDirty } from '../../editors/dirty-state-manager';
import { sendTransientRequest } from '../../panels/transient-request-panel';
import { globalEnvironmentsStore } from '../../store/global-environments';
import type { CollectionRoot, Entity } from '../../views/NativeSidebarViewProvider';
import { readSecrets } from '../utils/secrets';
import type { ChatToolApi } from '../utils/tool-api';
import { SEND_REQUEST_TOOL, describeResponse, registerSendRequestTool } from './send-request';

const selectedEnvironments = new Map<string, string>();

/** The requests saved in the sidebar's collections, by file path: the name and kind the sidebar gives each. */
const savedRequests = new Map<string, { label: string; contextValue: string }>();

vi.mock('../../editors/bruno-editor-provider', () => ({ sendRequestFromEditor: vi.fn() }));
vi.mock('../../editors/dirty-state-manager', () => ({ isDirty: vi.fn() }));
vi.mock('../../panels/transient-request-panel', () => ({ sendTransientRequest: vi.fn() }));
// A request file here holds only its method and URL, as JSON.
vi.mock('../../utils/parse', () => ({ parseRequest: (content: string) => ({ request: JSON.parse(content) }) }));
vi.mock('../../store/global-environments', () => ({
  globalEnvironmentsStore: { getActiveGlobalEnvironmentUid: vi.fn(), getGlobalEnvironments: vi.fn() }
}));
// The stores it reads have their own spec; the masking itself is the real one.
vi.mock('../utils/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/secrets')>()),
  readSecrets: vi.fn()
}));
vi.mock('../../store/ui-state-snapshot', () => ({
  default: class {
    findByPathname(pathname: string) {
      return { pathname, selectedEnvironment: selectedEnvironments.get(pathname) };
    }
  }
}));

type SendRequestTool = Parameters<ChatToolApi['lm']['registerTool']>[1];

const api = vscode as unknown as { lm?: unknown; LanguageModelToolResult?: unknown; LanguageModelTextPart?: unknown };
const workspace = vscode.workspace as { fs?: unknown };
const token = {} as vscode.CancellationToken;
const NO_VARIABLES = { collection: null, environment: null, globalEnvironment: null };

class LanguageModelTextPart {
  constructor(public value: string) {}
}

class LanguageModelToolResult {
  constructor(public content: unknown[]) {}
}

function collection(name: string, path: string, format: CollectionRoot['format'] = 'bru'): CollectionRoot {
  return { uid: `uid-of-${path}`, name, uri: vscode.Uri.file(path), format, ignore: [] } as unknown as CollectionRoot;
}

/** An editor whose chat takes tools from extensions, with `collections` in the sidebar; returns the tool it is given. */
function registerInChatEditor(...collections: CollectionRoot[]): SendRequestTool {
  const registerTool = vi.fn().mockReturnValue({ dispose: vi.fn() });
  Object.assign(api, { lm: { registerTool }, LanguageModelToolResult, LanguageModelTextPart });

  registerSendRequestTool(
    { subscriptions: [] } as unknown as vscode.ExtensionContext,
    {
      listCollections: async () => collections,
      findRequestEntity: async (uri) => {
        const saved = savedRequests.get(uri.path);

        return saved && {
          ...saved,
          uri,
          collection: collections.find((root) => uri.path.startsWith(`${root.uri.path}/`))
        } as unknown as Entity;
      }
    }
  );
  expect(registerTool).toHaveBeenCalledWith(SEND_REQUEST_TOOL, expect.anything());

  return registerTool.mock.calls[0]?.[1];
}

/** The files of each collection's `environments` folder, by that folder's path. */
function haveEnvironmentFiles(files: Record<string, string[]>): void {
  workspace.fs = {
    stat: vi.fn(async ({ path }: vscode.Uri) => {
      if (!files[path]) {
        throw new Error('not found');
      }

      return { type: vscode.FileType.Directory };
    }),
    readDirectory: vi.fn(async ({ path }: vscode.Uri) => (files[path] ?? []).map((name) => [name, vscode.FileType.File])),
    readFile: vi.fn(async () => new TextEncoder().encode(JSON.stringify({ method: 'POST', url: '{{baseUrl}}/refunds' })))
  };
}

const described = (result: { content: unknown[] }) => JSON.parse((result.content[0] as LanguageModelTextPart).value);

describe('describeResponse', () => {
  it('gives where variables came from, then the status, headers, timing and body', () => {
    const response = {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      duration: 12,
      size: 9,
      data: { id: 1 },
      dataBuffer: 'eyJpZCI6MX0=',
      timeline: []
    };
    const variablesFrom = { collection: 'Payments', environment: 'staging', globalEnvironment: null };

    expect(JSON.parse(describeResponse(response, variablesFrom, []))).toEqual({
      variablesFrom,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      durationMs: 12,
      sizeBytes: 9,
      body: '{"id":1}'
    });
  });

  it('keeps a text body as it came and cuts a long one', () => {
    expect(JSON.parse(describeResponse({ status: 200, data: '<p>hi</p>' }, NO_VARIABLES, [])).body).toBe('<p>hi</p>');

    const long = JSON.parse(describeResponse({ status: 200, data: 'x'.repeat(20_001) }, NO_VARIABLES, []));

    expect(long.body).toHaveLength(20_000);
    expect(long.bodyTruncatedAtChars).toBe(20_000);
  });

  it('says why a request got no response', () => {
    const failed = JSON.parse(describeResponse(
      { status: 0, statusText: 'ECONNREFUSED', data: null, error: 'ECONNREFUSED' },
      NO_VARIABLES,
      []
    ));

    expect(failed).toMatchObject({ status: 0, body: 'null', error: 'ECONNREFUSED' });
  });

  it('masks a secret the server echoed, wherever it stands, and before a long body is cut', () => {
    const token = 'tok-9f8e7d';
    const secrets = [{ name: 'token', value: token }];
    const echoed = JSON.parse(describeResponse(
      {
        status: 401,
        statusText: `Bad token ${token}`,
        headers: { 'x-echo': `Bearer ${token}` },
        data: { headers: { authorization: `Bearer ${token}` } },
        error: `getaddrinfo ENOTFOUND ${token}.example.com`
      },
      NO_VARIABLES,
      secrets
    ));

    expect(echoed).toMatchObject({
      statusText: 'Bad token [secret: token]',
      headers: { 'x-echo': 'Bearer [secret: token]' },
      body: '{"headers":{"authorization":"Bearer [secret: token]"}}',
      error: 'getaddrinfo ENOTFOUND [secret: token].example.com'
    });

    // The cut falls inside the secret: none of it is left before the cut.
    const long = JSON.parse(describeResponse(
      { status: 200, data: `${'x'.repeat(19_995)}${token}` },
      NO_VARIABLES,
      secrets
    ));

    expect(long.body).toBe(`${'x'.repeat(19_995)}[secr`);
  });
});

describe('registerSendRequestTool', () => {
  beforeEach(() => {
    vi.mocked(sendTransientRequest).mockReset().mockResolvedValue({ status: 200 });
    vi.mocked(sendRequestFromEditor).mockReset().mockResolvedValue({ status: 200 });
    vi.mocked(isDirty).mockReset().mockReturnValue(false);
    vi.mocked(readSecrets).mockReset().mockResolvedValue([]);
    savedRequests.clear();
    vi.mocked(globalEnvironmentsStore.getActiveGlobalEnvironmentUid).mockReturnValue(null);
    vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([]);
    selectedEnvironments.clear();
    haveEnvironmentFiles({});
    delete api.lm;
    delete api.LanguageModelToolResult;
    delete api.LanguageModelTextPart;
  });

  afterEach(() => {
    delete workspace.fs;
  });

  it('registers nothing in an editor without chat tools', () => {
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;

    registerSendRequestTool(context, { listCollections: async () => [], findRequestEntity: async () => undefined });

    expect(context.subscriptions).toHaveLength(0);
  });

  it('asks the user to approve the whole command, with what fills in its variables', async () => {
    const tool = registerInChatEditor();
    const curl = 'curl -X POST https://api.example.com/users -H \'X-Key: {{key}}\' -d \'{"name":"Ada"}\'';
    vi.mocked(globalEnvironmentsStore.getActiveGlobalEnvironmentUid).mockReturnValue('g2');
    vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([
      { uid: 'g1', name: 'Local', variables: [] },
      { uid: 'g2', name: 'Shared keys', variables: [] }
    ]);

    const prepared = await tool.prepareInvocation({ input: { curl } });

    expect(prepared?.invocationMessage).toBe('Sending POST https://api.example.com/users in Bruno');
    expect(prepared?.confirmationMessages?.title).toBe('Send this request in Bruno?');
    expect(prepared?.confirmationMessages?.message.value).toContain(curl);
    expect(prepared?.confirmationMessages?.message.value)
      .toContain('Collection: none · Environment: none · Global environment: Shared keys');
  });

  it('sends a request outside any collection and returns the response', async () => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'));
    vi.mocked(sendTransientRequest).mockResolvedValue({ status: 201, statusText: 'Created', data: { id: 7 } });

    const result = await tool.invoke(
      { input: { curl: 'curl -X POST https://api.example.com/users -d \'{"name":"Ada"}\'' } },
      token
    );

    const [, create, passedToken, target] = vi.mocked(sendTransientRequest).mock.calls[0]!;
    expect(create).toMatchObject({ type: 'http', request: { method: 'POST', url: 'https://api.example.com/users' } });
    expect(passedToken).toBe(token);
    expect(target).toBeUndefined();
    expect(described(result)).toMatchObject({ variablesFrom: NO_VARIABLES, status: 201, body: '{"id":7}' });
  });

  it('sends a GraphQL endpoint as a GraphQL request', async () => {
    const tool = registerInChatEditor();

    await tool.invoke({ input: { curl: 'curl https://api.example.com/graphql -d \'{"query":"{ me { id } }"}\'' } }, token);

    expect(vi.mocked(sendTransientRequest).mock.calls[0]![1].type).toBe('graphql');
  });

  it('sends in a collection named as the sidebar shows it, with the environment selected there', async () => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'), collection('Users', '/apis/users'));
    haveEnvironmentFiles({ '/apis/payments/environments': ['local.bru', 'staging.bru', 'notes.md'] });
    selectedEnvironments.set('/apis/payments', 'staging');
    const input = { curl: 'curl \'{{baseUrl}}/health\'', collection: 'payments' };

    const prepared = await tool.prepareInvocation({ input });
    const result = await tool.invoke({ input }, token);

    const [, create, , target] = vi.mocked(sendTransientRequest).mock.calls[0]!;
    expect(prepared?.confirmationMessages?.message.value)
      .toContain('Collection: Payments · Environment: staging · Global environment: none');
    expect(create).toMatchObject({ request: { url: '{{baseUrl}}/health' } });
    expect(target).toEqual({ uid: 'uid-of-/apis/payments', path: '/apis/payments', environment: 'staging' });
    expect(described(result).variablesFrom).toEqual({
      collection: 'Payments',
      environment: 'staging',
      globalEnvironment: null
    });
  });

  it('sends with the environment asked for in place of the selected one, in a collection given by its path', async () => {
    const tool = registerInChatEditor(
      collection('Payments', '/apis/payments', 'yml'),
      collection('Payments', '/other/payments')
    );
    haveEnvironmentFiles({ '/apis/payments/environments': ['local.yml', 'staging.yml'] });
    selectedEnvironments.set('/apis/payments', 'staging');

    await tool.invoke(
      { input: { curl: 'curl https://api.example.com', collection: '/apis/payments', environment: 'local' } },
      token
    );

    expect(vi.mocked(sendTransientRequest).mock.calls[0]![3]).toEqual({
      uid: 'uid-of-/apis/payments',
      path: '/apis/payments',
      environment: 'local'
    });
  });

  it('sends with no environment when none is selected, or the selected one is gone', async () => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'), collection('Users', '/apis/users'));
    haveEnvironmentFiles({ '/apis/payments/environments': ['local.bru'] });
    selectedEnvironments.set('/apis/payments', 'deleted-since');

    await tool.invoke({ input: { curl: 'curl https://api.example.com', collection: 'Payments' } }, token);
    await tool.invoke({ input: { curl: 'curl https://api.example.com', collection: 'Users' } }, token);

    const [[, , , paymentsTarget], [, , , usersTarget]] = vi.mocked(sendTransientRequest).mock.calls;
    expect(paymentsTarget).toEqual({ uid: 'uid-of-/apis/payments', path: '/apis/payments' });
    expect(usersTarget).toEqual({ uid: 'uid-of-/apis/users', path: '/apis/users' });
  });

  it.each([
    [
      { curl: 'get the users' },
      'Not a cURL command with a URL Bruno can read'
    ],
    [
      { curl: 'curl https://api.example.com', collection: 'Orders' },
      'No collection "Orders" in the Bruno sidebar. It has: Payments, Payments, Users'
    ],
    [
      { curl: 'curl https://api.example.com', collection: 'Payments' },
      'Several collections in the Bruno sidebar are named "Payments". Pass the folder path of one: /apis/payments, /other/payments'
    ],
    [
      { curl: 'curl https://api.example.com', collection: 'Users', environment: 'prod' },
      'No environment "prod" in the collection "Users". It has: local'
    ],
    [
      { curl: 'curl https://api.example.com', environment: 'prod' },
      'An environment belongs to a collection: pass "collection" with it'
    ]
  ])('refuses %o, telling the model what it can pass, and opens nothing', async (input, message) => {
    const tool = registerInChatEditor(
      collection('Payments', '/apis/payments'),
      collection('Payments', '/other/payments'),
      collection('Users', '/apis/users')
    );
    haveEnvironmentFiles({ '/apis/users/environments': ['local.bru'] });

    expect(await tool.prepareInvocation({ input })).toBeUndefined();
    await expect(tool.invoke({ input }, token)).rejects.toThrow(message);
    expect(sendTransientRequest).not.toHaveBeenCalled();
  });

  it('asks the user to approve a saved request by its method, URL and name', async () => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'));
    haveEnvironmentFiles({ '/apis/payments/environments': ['staging.bru'] });
    selectedEnvironments.set('/apis/payments', 'staging');
    savedRequests.set('/apis/payments/refunds/create-refund.bru', { label: 'Create Refund', contextValue: 'request:http' });
    const input = { collection: 'Payments', request: 'refunds/create-refund.bru' };

    const prepared = await tool.prepareInvocation({ input });
    vi.mocked(isDirty).mockReturnValue(true);
    const preparedWithEdits = await tool.prepareInvocation({ input });

    expect(prepared?.invocationMessage).toBe('Sending "Create Refund" in Bruno');
    expect(prepared?.confirmationMessages?.message.value).toContain('POST {{baseUrl}}/refunds');
    expect(prepared?.confirmationMessages?.message.value)
      .toContain('"Create Refund" · Collection: Payments · Environment: staging · Global environment: none');
    expect(preparedWithEdits?.confirmationMessages?.message.value)
      .toContain('"Create Refund", with the unsaved edits in its editor · Collection: Payments');
    expect(sendRequestFromEditor).not.toHaveBeenCalled();
  });

  it('returns the response with the secrets of its collection masked, read after it came', async () => {
    const payments = collection('Payments', '/apis/payments');
    const tool = registerInChatEditor(payments);
    savedRequests.set('/apis/payments/who.bru', { label: 'Who Am I', contextValue: 'request:http' });
    const echo = { status: 200, headers: { 'x-token': 'tok-9f8e7d' }, data: { token: 'tok-9f8e7d' } };
    const masked = { headers: { 'x-token': '[secret: token]' }, body: '{"token":"[secret: token]"}' };
    vi.mocked(sendRequestFromEditor).mockImplementation(async () => {
      vi.mocked(readSecrets).mockResolvedValue([{ name: 'token', value: 'tok-9f8e7d' }]);

      return echo;
    });
    vi.mocked(sendTransientRequest).mockResolvedValue(echo);

    const saved = await tool.invoke({ input: { collection: 'Payments', request: 'who.bru' } }, token);
    const oneOff = await tool.invoke({ input: { curl: 'curl https://api.example.com/who' } }, token);

    expect(described(saved)).toMatchObject(masked);
    expect(described(oneOff)).toMatchObject(masked);
    expect(vi.mocked(readSecrets).mock.calls).toEqual([[payments], [undefined]]);
  });

  it('masks secrets in the failure of a send too, and passes a cancellation on as it is', async () => {
    const tool = registerInChatEditor();
    const input = { curl: 'curl https://api.example.com/who' };
    vi.mocked(readSecrets).mockResolvedValue([{ name: 'token', value: 'tok-9f8e7d' }]);
    const cancelled = new vscode.CancellationError();
    vi.mocked(sendTransientRequest)
      .mockRejectedValueOnce(new Error('Invalid header value "Bearer tok-9f8e7d"'))
      .mockRejectedValueOnce(cancelled);

    await expect(tool.invoke({ input }, token)).rejects.toThrow('Invalid header value "Bearer [secret: token]"');
    await expect(tool.invoke({ input }, token)).rejects.toBe(cancelled);
  });

  it('sends a saved request from its editor, with the environment selected for its collection or the one asked for', async () => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'));
    const refund = expect.objectContaining({ path: '/apis/payments/refunds/create-refund.bru' });
    haveEnvironmentFiles({ '/apis/payments/environments': ['local.bru', 'staging.bru'] });
    selectedEnvironments.set('/apis/payments', 'staging');
    savedRequests.set('/apis/payments/refunds/create-refund.bru', { label: 'Create Refund', contextValue: 'request:graphql' });
    vi.mocked(sendRequestFromEditor).mockResolvedValue({ status: 201, data: { id: 7 } });

    const result = await tool.invoke(
      { input: { collection: '/apis/payments', request: 'refunds\\create-refund.bru' } },
      token
    );
    await tool.invoke(
      { input: { collection: 'payments', request: 'refunds/create-refund.bru', environment: 'local' } },
      token
    );

    expect(sendRequestFromEditor).toHaveBeenNthCalledWith(1, refund, 'staging', token);
    expect(sendRequestFromEditor).toHaveBeenNthCalledWith(2, refund, 'local', token);
    expect(described(result)).toMatchObject({
      variablesFrom: { collection: 'Payments', environment: 'staging', globalEnvironment: null },
      status: 201,
      body: '{"id":7}'
    });
    expect(sendTransientRequest).not.toHaveBeenCalled();
  });

  it.each([
    [
      { curl: 'curl https://api.example.com', collection: 'Payments', request: 'health.bru' },
      'Pass "curl" for a one-off request or "request" for a saved one, not both'
    ],
    [
      { request: 'health.bru' },
      'A saved request belongs to a collection: pass "collection" with it'
    ],
    [
      { collection: 'Payments', request: 'gone.bru' },
      'No request at "gone.bru" in the collection "Payments". Pass the request file\'s path inside the collection folder, for example users/get-user.bru'
    ],
    [
      { collection: 'Payments', request: 'stream.bru' },
      '"Stream Events" is not an HTTP or GraphQL request: only those can be sent this way'
    ],
    [
      { collection: 'Payments', request: 'health.bru', environment: 'prod' },
      'No environment "prod" in the collection "Payments". It has no environments'
    ]
  ])('refuses the saved request of %o, telling the model what it can pass, and sends nothing', async (input, message) => {
    const tool = registerInChatEditor(collection('Payments', '/apis/payments'));
    savedRequests.set('/apis/payments/health.bru', { label: 'Health', contextValue: 'request:http' });
    savedRequests.set('/apis/payments/stream.bru', { label: 'Stream Events', contextValue: 'request:grpc' });

    expect(await tool.prepareInvocation({ input })).toBeUndefined();
    await expect(tool.invoke({ input }, token)).rejects.toThrow(message);
    expect(sendRequestFromEditor).not.toHaveBeenCalled();
    expect(sendTransientRequest).not.toHaveBeenCalled();
  });

  it('passes on a failure to get a response', async () => {
    const tool = registerInChatEditor();
    vi.mocked(sendTransientRequest).mockRejectedValue(new Error('The request was closed before its response arrived'));

    const invoked = tool.invoke({ input: { curl: 'curl https://api.example.com' } }, token);

    await expect(invoked).rejects.toThrow('closed before its response');
  });
});
