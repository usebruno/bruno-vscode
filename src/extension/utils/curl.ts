import type { HttpRequestParam, KeyValue } from '@bruno-types';
import type { NewTransientRequest } from '../../utils/collection';
import { getRequestFromCurlCommand } from '../../utils/curl';
import { parseParamsFromUrl } from '../../utils/url';
import { uuid } from '../../utils/uuid';

export type CurlRequest = NewTransientRequest & {
  type: 'http' | 'graphql';
  request: {
    url: string;
    method: string;
    headers: KeyValue[];
    params: HttpRequestParam[];
    body: unknown;
    auth?: unknown
  };
};

/**
 * An HTTP or GraphQL request carrying what the curl command says: URL, method,
 * headers, body and basic auth, with the URL's query and path params. It is GraphQL when the URL ends in /graphql or the
 * content type says so, the rule the webview's New Request form applies.
 */
export function getRequestFromCurl(command: string): CurlRequest | undefined {
  const probe = getRequestFromCurlCommand(command);
  const contentType = probe?.headers?.find((header) => header.name.toLowerCase() === 'content-type')?.value;
  const isGraphql = probe?.url.endsWith('/graphql') || (typeof contentType === 'string' && contentType.includes('application/graphql'));
  const parsed = isGraphql ? getRequestFromCurlCommand(command, 'graphql-request') : probe;

  if (!parsed) {
    return undefined;
  }

  return {
    type: isGraphql ? 'graphql' : 'http',
    // A curl URL is already encoded; encoding it again would double-encode it.
    settings: { encodeUrl: false },
    request: {
      url: parsed.url,
      method: parsed.method.toUpperCase(),
      headers: (parsed.headers ?? []).map((header) => ({ uid: uuid(), ...header })),
      params: parseParamsFromUrl(parsed.url).map((param) => ({ uid: uuid(), ...param })),
      body: parsed.body,
      ...(parsed.auth ? { auth: parsed.auth } : {})
    }
  };
}
