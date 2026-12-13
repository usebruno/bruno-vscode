import type { Webview } from 'vscode';
import { CanceledError } from 'axios';
import { waitForProxyResolution } from './request-lifecycle';
import { stateManager } from '../../webview/state-manager';
import { registerHandler } from '../handlers';
import {
  getOAuth2TokenUsingClientCredentials,
  getOAuth2TokenUsingPasswordCredentials,
  getOAuth2TokenUsingAuthorizationCode,
  getOAuth2TokenUsingImplicitGrant,
  refreshOauth2Token,
  clearOauth2Credentials,
  oauth2Store,
  getStoredOauth2Credentials,
  waitForRequestCredential,
  waitForCredentialPersistence,
  hasPendingCredentialWrite,
  hasFailedCredentialWrite,
  isTokenExpired,
  placeOAuth2Token,
  OAuth2TokenResult,
  ResolveCertsAndProxyConfig
} from '../../utils/oauth2';
import { getCertsAndProxyConfig } from './cert-utils';
import { getProcessEnvVars } from '../../store/process-env';
import { isAuthorizationInProgress, cancelAuthorization } from './authorize-user-in-system-browser';
import { interpolate } from '@usebruno/common';
import { cloneDeep } from 'lodash';
import type { OAuth2, OAuth2CredentialsUpdate } from '@bruno-types/common/auth';

export interface OAuth2VariableContext {
  envVars?: Record<string, unknown>;
  runtimeVariables?: Record<string, unknown>;
  processEnvVars?: Record<string, string>;
}

interface FetchOAuth2Payload {
  itemUid: string;
  request: Record<string, unknown>;
  collection: Record<string, unknown>;
}

// TLS and proxy settings for a token URL, from the request and collection the webview sends.
const resolveCertsAndProxyConfigFromPayload = (
  { request, collection }: FetchOAuth2Payload,
  collectionUid: string
): ResolveCertsAndProxyConfig => (url, signal) => getCertsAndProxyConfig({
  signal,
  collectionUid,
  collection: { promptVariables: request.promptVariables as Record<string, string> | undefined },
  request: { url },
  envVars: (request.mergedVariables as Record<string, unknown>) || {},
  runtimeVariables: {},
  processEnvVars: getProcessEnvVars(collectionUid) as Record<string, string>,
  collectionPath: (collection as { pathname?: string }).pathname || '',
  globalEnvironmentVariables: (request.globalEnvironmentVariables as Record<string, unknown>) || {}
});

// A request can finish after a manual fetch or clear. Publish the current
// stored state to this collection, keeping exchange details on the origin.
const reconcileOAuth2Update = async (origin: Webview | null, update: OAuth2CredentialsUpdate, signal?: AbortSignal): Promise<void> => {
  const { collectionUid, itemUid, folderUid, url, credentialsId, error, debugInfo, runnerExecutionId } = update;
  const key = { collectionUid, url, credentialsId };
  const changed = update.credentialsRetained === false || (update.credentials && !update.credentialsRetained);
  if (!changed && !debugInfo && !error) {
    return;
  }
  while (changed && hasPendingCredentialWrite(key)) {
    await waitForCredentialPersistence(key);
  }
  const current = changed ? getStoredOauth2Credentials(key) : null;
  // A quarantined credential is masked, not proof of revocation.
  const credentialsRetained = !current && (hasFailedCredentialWrite(key) || update.credentialsRetained !== false);
  for (const view of stateManager.collectionWebviews(collectionUid)) {
    if (view !== origin && credentialsRetained) {
      continue;
    }
    const payload: OAuth2CredentialsUpdate = {
      ...key, itemUid, folderUid: folderUid ?? null, credentialsRetained,
      ...(!credentialsRetained && { credentials: current }),
      ...(view === origin && !signal?.aborted && { error, debugInfo, ...(runnerExecutionId && { runnerExecutionId }) })
    };
    stateManager.sendTo(view, 'main:credentials-update', payload);
  }
};

// The shared reconciliation owns persistence; a request owns only its wait.
// Even when a stopped request returns, editors receive the acknowledged state.
export const publishOAuth2Update = (origin: Webview | null, update: OAuth2CredentialsUpdate, signal?: AbortSignal): Promise<void> => {
  const publication = reconcileOAuth2Update(origin, update, signal);
  if (!signal) {
    return publication;
  }
  return waitForProxyResolution(() => publication, signal).catch((error) => {
    if (!signal.aborted) {
      throw error;
    }
    void publication.catch(() => console.error('Unable to reconcile OAuth2 credential state'));
  });
};

export function registerOAuth2Handlers(): void {
  // Fetch credentials (all grant types)
  registerHandler('renderer:fetch-oauth2-credentials', async (args) => {
    const [payload] = args as [FetchOAuth2Payload];
    const { request, collection } = payload;
    const collectionUid = (collection as { uid?: string; collectionUid?: string })?.uid
      || (collection as { uid?: string; collectionUid?: string })?.collectionUid || '';

    // Use mergedVariables from the webview if available (manual fetch path)
    const additionalVars = (request.mergedVariables as Record<string, unknown>) || undefined;
    const interpolatedRequest = interpolateOAuth2Config(request, additionalVars);
    const oauth2Config = ((interpolatedRequest.auth as { oauth2?: OAuth2 })?.oauth2 || interpolatedRequest.oauth2) as OAuth2 | undefined;
    const grantType = oauth2Config?.grantType;
    const resolveCertsAndProxyConfig = resolveCertsAndProxyConfigFromPayload(payload, collectionUid);

    switch (grantType) {
      case 'client_credentials':
        return getOAuth2TokenUsingClientCredentials({ request: interpolatedRequest, collectionUid, forceFetch: true, resolveCertsAndProxyConfig });
      case 'password':
        return getOAuth2TokenUsingPasswordCredentials({ request: interpolatedRequest, collectionUid, forceFetch: true, resolveCertsAndProxyConfig });
      case 'authorization_code':
        return getOAuth2TokenUsingAuthorizationCode({ request: interpolatedRequest, collectionUid, forceFetch: true, resolveCertsAndProxyConfig });
      case 'implicit':
        return getOAuth2TokenUsingImplicitGrant({ request: interpolatedRequest, collectionUid, forceFetch: true });
      default:
        throw new Error(`Unsupported OAuth2 grant type: ${grantType}`);
    }
  });

  // Refresh credentials
  registerHandler('renderer:refresh-oauth2-credentials', async (args) => {
    const [payload] = args as [FetchOAuth2Payload];
    const { request, collection } = payload;
    const collectionUid = (collection as { uid?: string; collectionUid?: string })?.uid
      || (collection as { uid?: string; collectionUid?: string })?.collectionUid || '';

    // Interpolate OAuth2 config before refresh (resolves {{variables}})
    const additionalVars = (request.mergedVariables as Record<string, unknown>) || undefined;
    const interpolatedRequest = interpolateOAuth2Config(request, additionalVars);
    return refreshOauth2Token({
      requestCopy: interpolatedRequest,
      collectionUid,
      resolveCertsAndProxyConfig: resolveCertsAndProxyConfigFromPayload(payload, collectionUid)
    });
  });

  // Clear cached credentials
  registerHandler('clear-oauth2-cache', async (args) => {
    const [collectionUid, url, credentialsId] = args as [string, string, string];
    if (!await clearOauth2Credentials({ collectionUid, url, credentialsId })) {
      if (oauth2Store.credentialUrls(collectionUid, credentialsId)?.has(url) === false) {
        for (const view of stateManager.collectionWebviews(collectionUid)) {
          stateManager.sendTo(view, 'main:credentials-clear', { collectionUid, url, credentialsId });
        }
      }
      throw new Error('Unable to clear OAuth2 credentials');
    }
    await publishOAuth2Update(null, { collectionUid, url, credentialsId, credentials: null, credentialsRetained: false });
  });

  // Check if browser authorization is in progress
  registerHandler('renderer:is-oauth2-authorization-request-in-progress', async () => {
    return isAuthorizationInProgress();
  });

  // Cancel pending browser authorization
  registerHandler('renderer:cancel-oauth2-authorization-request', async () => {
    const wasInProgress = isAuthorizationInProgress();
    cancelAuthorization();
    return { success: true, cancelled: wasInProgress };
  });
}

/**
 * Interpolate OAuth2 config values using the request's variable context.
 * The main interpolateVars call handles the request URL/headers/body, but
 * nested auth.oauth2 fields (accessTokenUrl, clientId, etc.) need separate
 * interpolation before we use them for token fetching.
 *
 * @param request - The request object with variable properties attached
 * @param additionalVars - Extra variables to merge in (from execution context or webview's getAllVariables)
 */
function interpolateOAuth2Config(
  request: Record<string, unknown>,
  additionalVars?: Record<string, unknown>
): Record<string, unknown> {
  const requestCopy = cloneDeep(request);
  const oauth2 = ((requestCopy.auth as { oauth2?: Record<string, unknown> })?.oauth2 || requestCopy.oauth2) as Record<string, unknown> | undefined;
  if (!oauth2) return requestCopy;

  // Build the variable context from the request (same sources as interpolateVars)
  // Flatten vars.req array into a key-value map (request variables defined in the Vars tab)
  const varsReqSource = (requestCopy as { vars?: { req?: Array<{ name: string; value: string; enabled?: boolean }> } })?.vars?.req || [];
  const flattenedRequestVars: Record<string, unknown> = {};
  for (const v of varsReqSource) {
    if (v.enabled !== false && v.name) {
      flattenedRequestVars[v.name] = v.value;
    }
  }

  const vars: Record<string, unknown> = {
    ...(requestCopy.globalEnvironmentVariables as Record<string, unknown> || {}),
    ...(requestCopy.collectionVariables as Record<string, unknown> || {}),
    ...(requestCopy.envVars as Record<string, unknown> || {}),
    ...(requestCopy.folderVariables as Record<string, unknown> || {}),
    ...(requestCopy.requestVariables as Record<string, unknown> || {}),
    ...flattenedRequestVars,
    ...(requestCopy.oauth2CredentialVariables as Record<string, unknown> || {}),
    ...(requestCopy.runtimeVariables as Record<string, unknown> || {}),
    ...(additionalVars || {}),
    ...(requestCopy.promptVariables as Record<string, unknown> || {}),
  };

  // Interpolate all string values in the oauth2 config
  const fieldsToInterpolate = [
    'accessTokenUrl', 'refreshTokenUrl', 'authorizationUrl', 'callbackUrl',
    'clientId', 'clientSecret', 'username', 'password', 'scope', 'state'
  ];

  for (const field of fieldsToInterpolate) {
    if (typeof oauth2[field] === 'string' && (oauth2[field] as string).includes('{{')) {
      oauth2[field] = (interpolate as (str: string, vars: Record<string, unknown>) => string)(oauth2[field] as string, vars);
    }
  }
  
  // Interpolate additional parameters (authorization, token, refresh)
  const additionalParameters = oauth2.additionalParameters as Record<string, unknown> | undefined;
  if (additionalParameters){
    ['authorization', 'token', 'refresh'].forEach((key) => {
      const params = additionalParameters[key];
      if (Array.isArray(params)) {
      params.forEach((param) => {
        if (param?.enabled){
          if (typeof param.name === 'string' && param.name.includes('{{')) {
              param.name = (interpolate as (str: string, vars: Record<string, unknown>) => string)(param.name, vars);
            }
            if (typeof param.value === 'string' && param.value.includes('{{')) {
              param.value = (interpolate as (str: string, vars: Record<string, unknown>) => string)(param.value, vars);
            }
        }
      })
      }
    })
  }


  // Write back interpolated config to both locations
  if ((requestCopy.auth as { oauth2?: Record<string, unknown> })?.oauth2) {
    (requestCopy.auth as { oauth2: Record<string, unknown> }).oauth2 = oauth2;
  }
  // Always ensure oauth2 is at top level — grant type functions read from request.oauth2.
  // When auth is inherited (mergeAuth), the config only lives at auth.oauth2;
  // without this, auto-fetch during request execution silently fails.
  requestCopy.oauth2 = oauth2;

  return requestCopy;
}

/**
 * Populate oauth2CredentialVariables on the request after token fetch.
 * Enables {{$oauth2.credentialsId.access_token}} syntax in scripts and tests.
 */
function populateOAuth2CredentialVariables(
  request: Record<string, unknown>,
  credentialsId: string,
  credentials: Record<string, unknown>
): void {
  const vars = (request.oauth2CredentialVariables || {}) as Record<string, unknown>;

  for (const [key, value] of Object.entries(credentials)) {
    vars[`$oauth2.${credentialsId}.${key}`] = value;
  }

  request.oauth2CredentialVariables = vars;
}

/**
 * Apply OAuth2 token to an outgoing request.
 * Called in the execution pipeline after variable interpolation, before prepareRequest.
 *
 * Mirrors the configureRequest logic in the main Bruno repo
 * (packages/bruno-electron/src/ipc/network/index.js lines 170-298).
 *
 * 1. Interpolates OAuth2 config values (accessTokenUrl, clientId, etc.)
 * 2. Checks stored credentials / auto-fetches / auto-refreshes
 * 3. Places the token on the request (header or query param)
 * 4. Populates oauth2CredentialVariables for script access
 */
export async function applyOAuth2ToRequest(
  request: Record<string, unknown>,
  collectionUid: string,
  variableContext?: OAuth2VariableContext,
  resolveCertsAndProxyConfig?: ResolveCertsAndProxyConfig,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) throw new CanceledError();
  const auth = request.auth as { mode?: string; oauth2?: OAuth2 } | undefined;
  const oauth2Raw = (request.oauth2 as OAuth2 | undefined) || auth?.oauth2;
  if (!oauth2Raw) return;

  // Build additional vars from execution context (envVars, runtimeVariables, processEnvVars)
  const additionalVars: Record<string, unknown> = {};
  if (variableContext?.envVars) {
    Object.assign(additionalVars, variableContext.envVars);
  }
  if (variableContext?.runtimeVariables) {
    Object.assign(additionalVars, variableContext.runtimeVariables);
  }
  if (variableContext?.processEnvVars) {
    additionalVars.process = { env: { ...variableContext.processEnvVars } };
  }

  const interpolatedRequest = interpolateOAuth2Config(request, additionalVars);
  const interpolatedAuth = interpolatedRequest.auth as { mode?: string; oauth2?: OAuth2 } | undefined;
  const oauth2 = (interpolatedRequest.oauth2 as OAuth2 | undefined) || interpolatedAuth?.oauth2;
  if (!oauth2) return;

  const { grantType, credentialsId = 'default', autoFetchToken } = oauth2;
  const url = oauth2.accessTokenUrl || '';
  const effectiveCredentialsId = credentialsId || 'default';

  if (!grantType) return;
  let result: OAuth2TokenResult | null = null;
  // The operation honors cancellation during preparation and browser auth.
  // A started token exchange owns its bounded completion and storage guards.
  const acquire = async (start: () => Promise<OAuth2TokenResult>): Promise<OAuth2TokenResult> => {
    if (signal?.aborted) {
      throw new CanceledError();
    }
    const operation = start();
    try {
      return await waitForProxyResolution(() => operation, signal);
    } catch (error) {
      if (signal?.aborted) {
        void operation.then((settled) => publishOAuth2Update(null, settled))
          .catch(() => { /* A cancelled exchange may reject before dispatch. */ });
      }
      throw error;
    }
  };

  const key = { collectionUid, url: grantType === 'implicit' ? oauth2.authorizationUrl || '' : url, credentialsId: effectiveCredentialsId };
  let cleared = false;
  while (hasPendingCredentialWrite(key)) {
    if (await waitForRequestCredential(key, signal) === 'cleared') {
      cleared = true;
      break;
    }
  }
  // A missing URL is a configuration diagnostic, not a credential revocation.
  if (!url && grantType !== 'implicit') {
    result = { collectionUid, url, credentialsId: effectiveCredentialsId, credentials: null,
      credentialsRetained: true, error: 'Access Token URL is required for OAuth2' };
  } else if (cleared || hasFailedCredentialWrite(key)) {
    result = { ...key, credentials: null, credentialsRetained: true,
      error: cleared ? 'OAuth2 credentials changed during token exchange' : 'Unable to save OAuth2 credentials' };
  } else if (grantType === 'client_credentials' || grantType === 'password') {
    const stored = getStoredOauth2Credentials({ collectionUid, url, credentialsId: effectiveCredentialsId });

    if (stored && !isTokenExpired(stored)) {
      placeOAuth2Token(request as { headers?: Record<string, string>; url?: string }, stored, oauth2);
      populateOAuth2CredentialVariables(request, effectiveCredentialsId, stored);
      return;
    }

    // Expired or missing — delegate to grant type function (handles auto-refresh/auto-fetch)
    if (grantType === 'client_credentials') {
      result = await acquire(() => getOAuth2TokenUsingClientCredentials({ request: interpolatedRequest, collectionUid, resolveCertsAndProxyConfig, signal }));
    } else {
      result = await acquire(() => getOAuth2TokenUsingPasswordCredentials({ request: interpolatedRequest, collectionUid, resolveCertsAndProxyConfig, signal }));
    }
  } else if (grantType === 'authorization_code' || grantType === 'implicit') {
    const storedUrl = grantType === 'implicit' ? (oauth2.authorizationUrl || '') : url;
    const stored = getStoredOauth2Credentials({ collectionUid, url: storedUrl, credentialsId: effectiveCredentialsId });

    if (stored && !isTokenExpired(stored)) {
      placeOAuth2Token(request as { headers?: Record<string, string>; url?: string }, stored, oauth2);
      populateOAuth2CredentialVariables(request, effectiveCredentialsId, stored);
      return;
    }

    // Auto-fetch for browser flows when autoFetchToken is true
    if (autoFetchToken) {
      if (grantType === 'authorization_code') {
        result = await acquire(() => getOAuth2TokenUsingAuthorizationCode({ request: interpolatedRequest, collectionUid, resolveCertsAndProxyConfig, signal }));
      } else {
        result = await acquire(() => getOAuth2TokenUsingImplicitGrant({ request: interpolatedRequest, collectionUid, signal }));
      }
    } else if (stored) {
      // Return expired token if autoFetchToken is disabled
      placeOAuth2Token(request as { headers?: Record<string, string>; url?: string }, stored, oauth2);
      populateOAuth2CredentialVariables(request, effectiveCredentialsId, stored);
      return;
    } else {
      return;
    }
  }

  if (signal?.aborted) {
    if (result) {
      void publishOAuth2Update(null, result).catch(() => console.error('Unable to reconcile OAuth2 credential state'));
    }
    throw new CanceledError();
  }
  // Place token and populate credential variables for script access
  if (result?.credentials) {
    placeOAuth2Token(request as { headers?: Record<string, string>; url?: string }, result.credentials, oauth2);
    populateOAuth2CredentialVariables(request, effectiveCredentialsId, result.credentials);
  }

  // Report failed exchanges independently of whether a token can be placed.
  if (result) {
    const existingOauth2Creds = request.oauth2Credentials as { folderUid?: string } | undefined;
    const update: OAuth2CredentialsUpdate = {
      ...result,
      credentialsId: effectiveCredentialsId,
      folderUid: existingOauth2Creds?.folderUid
    };
    request.oauth2Credentials = update;
  }
}
