import * as vscode from 'vscode';
import { normalizeCurlCommand } from '../../../utils/curl';
import { sendRequestFromEditor } from '../../editors/bruno-editor-provider';
import { isDirty } from '../../editors/dirty-state-manager';
import { sendTransientRequest } from '../../panels/transient-request-panel';
import { getRequestFromCurl } from '../../utils/curl';
import type { CurlRequest } from '../../utils/curl';
import { readText } from '../../utils/file';
import { parseRequest } from '../../utils/parse';
import type { CollectionRoot, Entity, NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';
import { getActiveGlobalEnvironment, getSelectedEnvironment, listEnvironments } from '../utils/environments';
import { findCollection } from '../utils/find-collection';
import { findRequest } from '../utils/find-request';
import { maskSecrets, readSecrets } from '../utils/secrets';
import type { Secret } from '../utils/secrets';
import { getChatToolApi } from '../utils/tool-api';

/** Matches `contributes.languageModelTools` in package.json. */
export const SEND_REQUEST_TOOL = 'bruno_send_request';

/** A response body longer than this is cut, so one large response cannot fill the model's context. */
const MAX_BODY_CHARS = 20_000;

/** Matches the tool's `inputSchema` in package.json. */
interface SendRequestInput {
  curl?: string;
  request?: string;
  collection?: string;
  environment?: string;
}

/** A one-off request, as the cURL command it came as. */
interface OneOffRequest {
  command: string;
  curl: CurlRequest;
}

/** A request saved in a collection, as the sidebar shows it, with the method and URL its file holds. */
interface SavedRequest {
  saved: Entity;
  method: string;
  url: string;
}

/** A call to the tool, read and checked: what is sent, and where its {{variables}} come from. */
interface SendCall {
  request: OneOffRequest | SavedRequest;
  /** The collection the request is sent in; undefined for one sent outside any collection. */
  collection: CollectionRoot | undefined;
  /** The environment of `collection` it is sent with. */
  environment: string | undefined;
  /** The active global environment, whose variables reach every request. */
  globalEnvironment: string | undefined;
}

type Sidebar = Pick<NativeSidebarViewProvider, 'listCollections' | 'findRequestEntity'>;

/** The kinds of request that are sent over the channel the tool listens on for the response. */
const SENDABLE_KINDS = ['request:http', 'request:graphql'];

/** The environment of `collection` to send with: `wanted` when given, else the one selected for it in Bruno. */
async function findEnvironment(collection: CollectionRoot, wanted: string | undefined): Promise<string | undefined> {
  const environments = await listEnvironments(collection);

  if (wanted === undefined) {
    return getSelectedEnvironment(collection, environments);
  }

  if (!environments.includes(wanted)) {
    const names = environments.join(', ');

    throw new Error(`No environment "${wanted}" in the collection "${collection.name}". ${names ? `It has: ${names}` : 'It has no environments'}`);
  }

  return wanted;
}

/** The saved request a call names. Throws, with what the model can pass instead, when it cannot be sent from here. */
async function readSavedRequest(sidebar: Sidebar, collection: string, requestPath: string): Promise<SavedRequest> {
  const saved = await findRequest(sidebar, collection, requestPath);
  if (!SENDABLE_KINDS.includes(String(saved.contextValue))) {
    throw new Error(`"${saved.label}" is not an HTTP or GraphQL request: only those can be sent this way`);
  }

  const { request } = parseRequest(
    await readText(saved.uri),
    { format: saved.collection.format }
  ) as { request?: { method?: string; url?: string } };

  return { saved, method: request?.method ?? '', url: request?.url ?? '' };
}

/** Throws, with what the model can pass instead, on a request, collection or environment that cannot be used. */
async function readCall(sidebar: Sidebar, input: SendRequestInput): Promise<SendCall> {
  if (input.curl && input.request) {
    throw new Error('Pass "curl" for a one-off request or "request" for a saved one, not both');
  }

  if ((input.environment || input.request) && !input.collection) {
    throw new Error(`${input.request ? 'A saved request' : 'An environment'} belongs to a collection: pass "collection" with it`);
  }

  // The input is the model's: the schema names the types, and nothing holds the model to them.
  const requestedEnvironment = input.environment ? String(input.environment) : undefined;
  const globalEnvironment = getActiveGlobalEnvironment()?.name;

  if (input.request) {
    const request = await readSavedRequest(sidebar, String(input.collection), String(input.request));
    const { collection } = request.saved;

    return { request, collection, environment: await findEnvironment(collection, requestedEnvironment), globalEnvironment };
  }

  const command = normalizeCurlCommand(String(input.curl ?? ''));
  const curl = getRequestFromCurl(command);
  if (!curl) {
    throw new Error('Not a cURL command with a URL Bruno can read');
  }

  const collection = input.collection ? await findCollection(sidebar, String(input.collection)) : undefined;
  const environment = collection && await findEnvironment(collection, requestedEnvironment);

  return { request: { command, curl }, collection, environment, globalEnvironment };
}

/**
 * What the model is told of a response: where its variables came from, then its status, headers,
 * timing and body, as JSON. A server can echo what it was sent, so `secrets` are masked in all of it.
 */
export function describeResponse(response: Record<string, unknown>, variablesFrom: Record<string, string | null>, secrets: Secret[]): string {
  const { status, duration, size } = response;
  const { statusText, headers, data, error } = maskSecrets(
    {
      statusText: response.statusText,
      headers: response.headers,
      data: response.data,
      error: response.error
    },
    secrets
  );
  const body = typeof data === 'string' ? data : JSON.stringify(data ?? null);

  return JSON.stringify({
    variablesFrom,
    status,
    statusText,
    headers,
    durationMs: duration,
    sizeBytes: size,
    body: body.slice(0, MAX_BODY_CHARS),
    ...(body.length > MAX_BODY_CHARS ? { bodyTruncatedAtChars: MAX_BODY_CHARS } : {}),
    ...(error ? { error } : {})
  });
}

/**
 * Lets the editor's chat send a request the way a user would, so the user sees what was sent and
 * what came back, and can edit and resend it..
 */
export function registerSendRequestTool(context: vscode.ExtensionContext, sidebar: Sidebar): void {
  const api = getChatToolApi();
  if (!api) {
    return;
  }

  context.subscriptions.push(
    api.lm.registerTool<SendRequestInput>(
      SEND_REQUEST_TOOL,
      {
        // The request leaves the machine, so the user approves it with the whole command in view,
        // and with what fills in its {{variables}}: the command alone does not show their values.
        prepareInvocation: async ({ input }) => {
          // A call that cannot be read has nothing to approve; `invoke` tells the model why.
          const call = await readCall(sidebar, input).catch(() => undefined);
          if (!call) {
            return undefined;
          }

          const { request, collection, environment, globalEnvironment } = call;
          const variablesFrom = `Collection: ${collection?.name ?? 'none'} · Environment: ${environment ?? 'none'} · Global environment: ${globalEnvironment ?? 'none'}`;

          if ('saved' in request) {
            const { saved, method, url } = request;

            return {
              invocationMessage: `Sending "${saved.label}" in Bruno`,
              confirmationMessages: {
                title: 'Send this request in Bruno?',
                message: new vscode.MarkdownString()
                  .appendCodeblock(`${method} ${url}`, 'http')
                  // The editor sends what it shows, which the file does not hold yet.
                  .appendText(`"${saved.label}"${isDirty(saved.uri.fsPath) ? ', with the unsaved edits in its editor' : ''} · ${variablesFrom}`)
              }
            };
          }

          return {
            invocationMessage: `Sending ${request.curl.request.method} ${request.curl.request.url} in Bruno`,
            confirmationMessages: {
              title: 'Send this request in Bruno?',
              message: new vscode.MarkdownString().appendCodeblock(request.command, 'sh').appendText(variablesFrom)
            }
          };
        },
        invoke: async ({ input }, token) => {
          const { request, collection, environment, globalEnvironment } = await readCall(sidebar, input);

          const sent = 'saved' in request
            ? sendRequestFromEditor(request.saved.uri, environment, token)
            : sendTransientRequest(context, request.curl, token, collection && {
              uid: collection.uid,
              path: collection.uri.fsPath,
              ...(environment ? { environment } : {})
            });

          // The secrets are read once the request is over: one of its scripts can have set one on the way.
          const response = await sent.catch(async (error: unknown) => {
            if (error instanceof vscode.CancellationError) {
              throw error;
            }

            // A failure can quote the request as it was sent, and the model reads it too.
            throw new Error(maskSecrets(error instanceof Error ? error.message : String(error), await readSecrets(collection)));
          });

          return new api.LanguageModelToolResult(
            [new api.LanguageModelTextPart(describeResponse(
              response,
              {
                collection: collection?.name ?? null,
                environment: environment ?? null,
                globalEnvironment: globalEnvironment ?? null
              },
              await readSecrets(collection)
            ))
            ]
          );
        }
      }));
}
