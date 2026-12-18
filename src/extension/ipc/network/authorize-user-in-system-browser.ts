/**
 * OAuth2 authorization using system browser.
 * Opens the authorization URL in the user's default browser and listens
 * for the callback via VS Code's URI handler.
 *
 * Supports both authorization code flow (code in query params)
 * and implicit flow (token in URL fragment).
 *
 * For implicit flow, since URI handlers don't receive fragments,
 * we use a local HTTP server to capture the redirect.
 */

import * as vscode from 'vscode';
import * as http from 'http';
import type { OAuthAdditionalParameter } from '@bruno-types/common/auth';

const AUTHORIZATION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// The hosted callback page routes to the editor named in a `bruno.<scheme>.` state prefix,
// defaulting to `vscode://`, so VS Code's state needs no prefix.
const STATE_SCHEME_PREFIX = 'bruno.';
// Must match ALLOWED_SCHEMES on the hosted callback page; other schemes would fallback to vscode.
const SAFE_URI_SCHEMES: string[] =['vscode-insiders', 'cursor', 'windsurf'];

export function getStateWithEditorScheme(state?: string): string | undefined {
  const scheme = vscode.env.uriScheme;
  if (!state || !SAFE_URI_SCHEMES.includes(scheme)) {
    return state;
  }
  return `${STATE_SCHEME_PREFIX}${scheme}.${state}`;
}

// --- Module-level state for browser auth tracking ---

let pendingAuthResolve: ((value: AuthorizationResult) => void) | null = null;
let pendingAuthReject: ((reason: Error) => void) | null = null;
let expectedState: string | null = null;
let authTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
let localServer: http.Server | null = null;

export function isAuthorizationInProgress(): boolean {
  return pendingAuthResolve !== null;
}

export function cancelAuthorization(): void {
  settleReject(new Error('Authorization was cancelled by user'));
}

function cleanup(): void {
  expectedState = null;
  pendingAuthResolve = null;
  pendingAuthReject = null;
  if (authTimeoutHandle) {
    clearTimeout(authTimeoutHandle);
    authTimeoutHandle = null;
  }
  if (localServer) {
    localServer.close();
    localServer = null;
  }
}

// Capture the pending callback before cleanup() clears it, then settle.
function settleResolve(result: AuthorizationResult): void {
  const resolve = pendingAuthResolve;
  cleanup();
  resolve?.(result);
}

function settleReject(error: Error): void {
  const reject = pendingAuthReject;
  cleanup();
  reject?.(error);
}

// --- URI handler for authorization code callback ---

export function createOAuth2UriHandler(): vscode.UriHandler {
  return {
    handleUri(uri: vscode.Uri): void {
      if (!pendingAuthResolve) return;

      const params = new URLSearchParams(uri.query);
      const error = params.get('error');
      if (error) {
        const desc = params.get('error_description') || error;
        settleReject(new Error(`OAuth2 authorization error: ${desc}`));
        return;
      }

      // Validate state to protect against CSRF / authorization code injection.
      const returnedState = params.get('state') || new URLSearchParams(uri.fragment).get('state');
      if (!expectedState || returnedState !== expectedState) {
        settleReject(new Error('OAuth2 state mismatch: the returned state does not match the issued state.'));
        return;
      }

      const code = params.get('code');
      if (code) {
        settleResolve({ authorizationCode: code, callbackUri: uri.toString(true) });
        return;
      }

      // For implicit flow via URI handler (unlikely since fragments aren't forwarded)
      const accessToken = params.get('access_token');
      if (accessToken) {
        settleResolve({
          implicitTokens: {
            access_token: accessToken,
            token_type: params.get('token_type') || 'Bearer',
            expires_in: params.get('expires_in') || undefined,
            scope: params.get('scope') || undefined,
            state: params.get('state') || undefined
          }
        });
      }
    }
  };
}

// --- Types ---

export interface AuthorizationResult {
  authorizationCode?: string;
  authorizeUrl?: string;
  callbackUri?: string;
  implicitTokens?: {
    access_token: string;
    token_type: string;
    expires_in?: string | undefined;
    scope?: string | undefined;
    state?: string | undefined;
  };
}

interface AuthorizationCodeOptions {
  authorizationUrl: string;
  callbackUrl: string;
  clientId: string;
  scope?: string | undefined;
  state?: string;
  pkce?: boolean;
  codeChallenge?: string | undefined;
  additionalParameters?: OAuthAdditionalParameter[];
}

interface ImplicitFlowOptions {
  authorizationUrl: string;
  callbackUrl: string;
  clientId: string;
  scope?: string | undefined;
  state?: string;
  additionalParameters?: OAuthAdditionalParameter[];
}

export async function getOAuth2AuthorizationCode(options: AuthorizationCodeOptions): Promise<AuthorizationResult> {
  if (isAuthorizationInProgress()) {
    cancelAuthorization();
  }

  const { authorizationUrl, callbackUrl, clientId, scope, pkce, codeChallenge, additionalParameters } = options;
  const state = getStateWithEditorScheme(options.state);

  const url = new URL(authorizationUrl);
  url.searchParams.append('response_type', 'code');
  url.searchParams.append('client_id', clientId);

  if (callbackUrl) {
    url.searchParams.append('redirect_uri', callbackUrl);
  }
  if (scope) {
    url.searchParams.append('scope', scope);
  }
  if (state) {
    url.searchParams.append('state', state);
  }
  if (pkce && codeChallenge) {
    url.searchParams.append('code_challenge', codeChallenge);
    url.searchParams.append('code_challenge_method', 'S256');
  }

  // Apply additional authorization parameters (queryparams only for auth URL)
  if (additionalParameters?.length) {
    additionalParameters.forEach((param) => {
      if (param.enabled && param.name && param.sendIn === 'queryparams') {
        url.searchParams.append(param.name, param.value || '');
      }
    });
  }

  return openBrowserAndWaitForCallback(url.toString(), state);
}

export async function getOAuth2ImplicitToken(options: ImplicitFlowOptions): Promise<AuthorizationResult> {
  if (isAuthorizationInProgress()) {
    cancelAuthorization();
  }

  const { authorizationUrl, callbackUrl, clientId, scope, additionalParameters } = options;
  const state = getStateWithEditorScheme(options.state);

  const url = new URL(authorizationUrl);
  url.searchParams.append('response_type', 'token');
  url.searchParams.append('client_id', clientId);

  if (callbackUrl) {
    url.searchParams.append('redirect_uri', callbackUrl);
  }
  if (scope) {
    url.searchParams.append('scope', scope);
  }
  if (state) {
    url.searchParams.append('state', state);
  }

  if (additionalParameters?.length) {
    additionalParameters.forEach((param) => {
      if (param.enabled && param.name && param.sendIn === 'queryparams') {
        url.searchParams.append(param.name, param.value || '');
      }
    });
  }

  return openBrowserAndWaitForCallback(url.toString(), state);
}

async function openBrowserAndWaitForCallback(authorizeUrl: string, state?: string): Promise<AuthorizationResult> {
  return new Promise<AuthorizationResult>((resolve, reject) => {
    pendingAuthResolve = (result) => resolve({ ...result, authorizeUrl });
    pendingAuthReject = reject;
    expectedState = state || null;

    authTimeoutHandle = setTimeout(() => {
      settleReject(new Error('OAuth2 authorization timed out after 5 minutes'));
    }, AUTHORIZATION_TIMEOUT_MS);

    vscode.env.openExternal(vscode.Uri.parse(authorizeUrl)).then((opened) => {
      if (!opened) {
        settleReject(new Error('Failed to open authorization URL in system browser'));
      }
    });
  });
}