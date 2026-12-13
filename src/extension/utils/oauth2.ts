import { AxiosError, AxiosRequestConfig, AxiosResponse, ResponseType, CanceledError } from 'axios';
import crypto from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import qs from 'qs';
import Oauth2Store from '../store/oauth2';
import { createAxiosInstance, axiosOptionsFromCertsAndProxyConfig } from '../ipc/network/axios-instance';
import { createRequestDeadline, remainingRequestTime, requestTimeoutError, waitForOutgoingRequest, waitForProxyResolution } from '../ipc/network/request-lifecycle';
import { preferencesUtil } from '../store/preferences';
import type { CertsAndProxyConfigResult } from '../ipc/network/cert-utils';
import type { OAuth2, OAuthAdditionalParameter, OAuth2TokenResult } from '@bruno-types/common/auth';
export type { OAuth2TokenResult } from '@bruno-types/common/auth';
import {
  getOAuth2AuthorizationCode,
  getOAuth2ImplicitToken,
  type AuthorizationResult
} from '../ipc/network/authorize-user-in-system-browser';

const BRUNO_OAUTH2_CALLBACK_URL = 'https://oauth.usebruno.com/vscode/callback';
// Token acquisition is a prerequisite for other requests; never wait forever.
const DEFAULT_TOKEN_REQUEST_TIMEOUT_MS = 30_000;
// Node timers above this signed 32-bit limit fire after 1ms instead.
const MAX_TOKEN_REQUEST_TIMEOUT_MS = 2_147_483_647;

const oauth2Store = new Oauth2Store();
const CREDENTIAL_STORAGE_ERROR = 'Unable to save OAuth2 credentials';


/** Resolves the TLS and proxy settings for a token request's URL. */
export type ResolveCertsAndProxyConfig = (url: string, signal: AbortSignal) => Promise<CertsAndProxyConfigResult>;

interface TokenRequestConfig {
  method: string;
  url: string;
  headers: Record<string, string>;
  data: string;
  responseType: ResponseType;
}


type CredentialKey = Pick<OAuth2TokenResult, 'collectionUid' | 'url' | 'credentialsId'>;
type ExchangeInput = { request: TokenRequestConfig; transport?: string; systemPolicy?: string };
type RefreshInput = ExchangeInput & { grant: Pick<OAuth2, 'grantType' | 'clientId' | 'clientSecret' | 'scope' |
  'username' | 'password' | 'authorizationUrl' | 'callbackUrl' | 'pkce' | 'state'>; previous: Record<string, unknown> };

// An exchange with unresolved settings must never match a peer. Hash the
// resolved TLS material in memory, without retaining private keys or logging it.
const transportFingerprintKey = crypto.randomBytes(32);
const transportFingerprint = (settings?: CertsAndProxyConfigResult): string =>
  crypto.createHmac('sha256', transportFingerprintKey)
    .update(JSON.stringify(settings ? {
      proxyMode: settings.proxyMode,
      proxyConfig: settings.proxyConfig,
      tls: settings.httpsAgentRequestFields
    } : null)).digest('hex');

const equivalentExchange = (left?: ExchangeInput, right?: ExchangeInput): boolean =>
  !!left?.transport && !!right?.transport && isDeepStrictEqual(left, right);

// Saving this exchange's own rotated grant does not require knowing the
// host's route. Still require the same request, grant version and TLS policy.
// Only equivalentExchange can authorize borrowing a peer's credentials.
const matchesInvalidatedGrant = (refresh: RefreshInput, invalidated?: RefreshInput): boolean => {
  if (!invalidated || !refresh.systemPolicy || !invalidated.systemPolicy) {
    return equivalentExchange(refresh, invalidated);
  }

  return isDeepStrictEqual({ ...refresh, transport: undefined }, { ...invalidated, transport: undefined });
};

type GrantWrite = { credentials: Record<string, unknown>; refresh?: RefreshInput; exchange?: ExchangeInput };
type PendingGrant = CredentialKey & {
  signal?: AbortSignal;
  manualFetch?: boolean;
  cleared?: boolean;
  replaced?: boolean;
  renewing?: boolean;
  invalidatedByPeer?: RefreshInput;
  refresh?: RefreshInput;
  exchange?: ExchangeInput;
  winner?: GrantWrite;
};
type GrantOptions = {
  request: Record<string, unknown>;
  collectionUid: string;
  forceFetch?: boolean;
  resolveCertsAndProxyConfig?: ResolveCertsAndProxyConfig;
  signal?: AbortSignal;
};

// Keep mutation state only for active exchanges. Explicit clears supersede
// pending grants even if invalid_grant already removed the entry. Internal
// expiry/invalidation clears use the store directly to allow their fallback.
const pendingGrants = new Set<PendingGrant>();

// The readable Memento cache can contain an unacknowledged write. Block its
// use until persistence completes, and quarantine a rejected write until an
// explicit clear or a new successful save replaces it.
type CredentialWrite = CredentialKey & { completion: Promise<boolean>; quarantine: Promise<boolean>; failed: boolean };
const credentialWrites = new Map<string, CredentialWrite>();
type ClearScope = Omit<CredentialKey, 'url'> & { url?: string; completion: Promise<boolean> };
const activeClears = new Set<ClearScope>();
const matchesClear = (scope: Omit<ClearScope, 'completion'>, key: CredentialKey): boolean =>
  scope.collectionUid === key.collectionUid && scope.credentialsId === key.credentialsId &&
  (scope.url === undefined || scope.url === key.url);
const pendingClear = (key: CredentialKey) => [...activeClears].find((scope) => matchesClear(scope, key));
const credentialKey = ({ collectionUid, url, credentialsId }: CredentialKey): string => JSON.stringify([collectionUid, url, credentialsId]);
export const hasPendingCredentialWrite = (key: CredentialKey): boolean => {
  const write = credentialWrites.get(credentialKey(key));
  return !!pendingClear(key) || (!!write && !write.failed);
};
export const hasFailedCredentialWrite = (key: CredentialKey): boolean => credentialWrites.get(credentialKey(key))?.failed === true;
export const waitForCredentialPersistence = async (key: CredentialKey, signal?: AbortSignal): Promise<boolean> => {
  const id = credentialKey(key);
  for (;;) {
    if (signal?.aborted) throw new CanceledError();
    const clear = pendingClear(key);
    if (clear) {
      await waitForProxyResolution(() => clear.completion, signal);
      continue;
    }
    const write = credentialWrites.get(id);
    if (!write) return true;
    if (write.failed) return false;
    await waitForProxyResolution(() => write.completion, signal);
  }
};
export const waitForRequestCredential = async (key: CredentialKey, signal?: AbortSignal): Promise<'ready' | 'failed' | 'cleared'> => {
  const pending: PendingGrant = { ...key, signal };
  pendingGrants.add(pending);
  try {
    while (hasPendingCredentialWrite(key)) {
      await waitForCredentialPersistence(key, pending.signal);
    }
    if (pending.cleared) return 'cleared';
    return hasFailedCredentialWrite(key) ? 'failed' : 'ready';
  } finally {
    pendingGrants.delete(pending);
  }
};
const trackGrant = (
  run: (options: GrantOptions, pending: PendingGrant) => Promise<OAuth2TokenResult>,
  urlField: 'accessTokenUrl' | 'authorizationUrl' = 'accessTokenUrl'
) => async (options: GrantOptions): Promise<OAuth2TokenResult> => {
  const oauth = options.request.oauth2 as OAuth2 | undefined;
  const pending: PendingGrant = {
    collectionUid: options.collectionUid, url: oauth?.[urlField] || '',
    credentialsId: oauth?.credentialsId || 'default', signal: options.signal,
    manualFetch: options.forceFetch
  };
  pendingGrants.add(pending);
  try {
    if (pending.signal?.aborted) throw new CanceledError();
    return await run(options, pending);
  } finally {
    pendingGrants.delete(pending);
  }
};

// A cache key can be shared by different clients. Only concurrent refreshes
// of the same grant with the same inputs may reuse a winning token.
const supersedeGrants = (
  collectionUid: string, url: string | undefined, credentialsId: string,
  write?: GrantWrite, owner?: PendingGrant
) => {
  for (const grant of pendingGrants) {
    if (grant === owner || grant.collectionUid !== collectionUid || grant.credentialsId !== credentialsId ||
        (url !== undefined && grant.url !== url) || grant.cleared) {
      continue;
    }
    if (!write) {
      // An already dispatched refresh may have rotated the provider's token.
      // Defer its clear decision until the explicit deletion is acknowledged.
      if (!grant.refresh) grant.cleared = true;
    } else {
      grant.replaced = true;
      // The peer may still be resolving TLS settings. Retain the candidate
      // only for this in-flight grant and verify equivalence at consumption.
      grant.winner = write;
    }
  }
};

const equivalentWinner = (pending: PendingGrant, current: Record<string, unknown> | null): Record<string, unknown> | undefined => {
  const winner = pending.winner;
  if (!pending.cleared && current && winner && sameCredentials(current, winner.credentials) &&
      (equivalentExchange(pending.refresh, winner.refresh) || equivalentExchange(pending.exchange, winner.exchange))) {
    return current;
  }

  return undefined;
};

// A fresh exchange can still use its own response without overwriting a
// concurrent write. A fallback belongs to the old grant and must stop.
const grantCancelled = (pending: PendingGrant) => {
  if (pending.signal?.aborted) throw new CanceledError();
  return pending.cleared || (pending.renewing && pending.replaced);
};

export const persistOauth2Credentials = async ({ collectionUid, url, credentials, credentialsId }: {
  collectionUid: string;
  url: string;
  credentials: Record<string, unknown>;
  credentialsId: string;
}, refresh?: RefreshInput, exchange?: ExchangeInput, owner?: PendingGrant,
  expected?: Record<string, unknown> | null): Promise<boolean> => {
  if (owner?.signal?.aborted) throw new CanceledError();
  if (credentials.error || !credentials.access_token) return false;
  const enhancedCredentials = {
    ...credentials,
    created_at: Date.now()
  };
  const saved = oauth2Store.updateCredentialsForCollection({ collectionUid, url, credentials: enhancedCredentials, credentialsId,
    ...(expected !== undefined && { expected }) });
  if (!saved) return false;
  const key = { collectionUid, url, credentialsId };
  const id = credentialKey(key);
  const outcome = Promise.resolve(saved.persistence ?? true);
  const write: CredentialWrite = { ...key, failed: false,
    completion: outcome.then((result) => result === true),
    quarantine: outcome.then((result) => result === false) };
  credentialWrites.set(id, write);
  const persisted = await write.completion;
  const quarantine = await write.quarantine;
  if (credentialWrites.get(id) === write) {
    if (persisted) {
      supersedeGrants(collectionUid, url, credentialsId, { credentials: enhancedCredentials, refresh, exchange }, owner);
      credentialWrites.delete(id);
    } else if (quarantine) {
      write.failed = true;
    } else {
      // Acknowledgement superseded by another window is not a failed grant.
      credentialWrites.delete(id);
    }
  }
  return persisted;
};

const clearCredentialWrite = async (scope: Omit<ClearScope, 'completion'>, expected?: Record<string, unknown> | null,
  onSettled?: (cleared: boolean) => void): Promise<boolean> => {
  const { collectionUid, url, credentialsId } = scope;
  const completion = Promise.resolve(oauth2Store.clearCredentialsForCollection(
    expected === undefined ? scope : { ...scope, expected })).then(Boolean, () => false);
  const clear = { ...scope, completion };
  activeClears.add(clear);
  const keys = new Set<string>(url === undefined ? oauth2Store.credentialUrls(collectionUid, credentialsId) ?? [] : [url]);
  for (const write of credentialWrites.values()) {
    if (matchesClear(scope, write)) keys.add(write.url);
  }
  const clearing: [string, CredentialWrite][] = [];
  // Capture the previous operation's eventual outcome, not its mere presence.
  // A clear queued behind a successful save or another failed explicit clear
  // must not quarantine an acknowledged grant.
  const remaining = completion.then((cleared) => cleared ? undefined : oauth2Store.credentialUrls(collectionUid, credentialsId));
  for (const target of keys) {
    const key = { collectionUid, url: target, credentialsId };
    const id = credentialKey(key);
    const prior = credentialWrites.get(id);
    const quarantine = completion.then(async (cleared) => {
      if (cleared || (await remaining)?.has(target) === false) return false;
      if (expected === undefined) return prior ? await prior.quarantine : false;
      const current = oauth2Store.getCredentialsForCollection(key) as Record<string, unknown> | null;
      return !current || sameCredentials(current, expected ?? {});
    });
    const guard: CredentialWrite = { ...key, failed: false, completion, quarantine };
    credentialWrites.set(id, guard);
    clearing.push([id, guard]);
  }
  try {
    const cleared = await completion;
    for (const [id, guard] of clearing) {
      const quarantine = await guard.quarantine;
      if (credentialWrites.get(id) !== guard) continue;
      if (quarantine) {
        guard.failed = true;
      } else {
        credentialWrites.delete(id);
      }
    }
    onSettled?.(cleared);
    return cleared;
  } finally {
    activeClears.delete(clear);
  }
};

const automaticClearFailure = (key: CredentialKey, expected: Record<string, unknown> | null,
  debugInfo?: OAuth2TokenResult['debugInfo']): OAuth2TokenResult & { superseded?: boolean } => {
  const latest = oauth2Store.getCredentialsForCollection(key) as Record<string, unknown> | null;
  if (latest === null || !expected || !sameCredentials(latest, expected)) {
    return { ...supersededGrant(key, debugInfo), superseded: true };
  }
  return { ...key, credentials: null, credentialsRetained: true, error: CREDENTIAL_STORAGE_ERROR, debugInfo };
};

export const clearOauth2Credentials = (scope: Omit<ClearScope, 'completion'>): Promise<boolean> => {
  const refreshing = [...pendingGrants].filter((grant) => grant.refresh && matchesClear(scope, grant));
  supersedeGrants(scope.collectionUid, scope.url, scope.credentialsId);
  return clearCredentialWrite(scope, undefined, (cleared) => {
    for (const grant of refreshing) {
      // A confirmed clear wins, even if a different token arrives later.
      // A failed clear must not resurrect an absent grant, but an unchanged
      // acknowledged grant can still accept its own rotated refresh response.
      if (cleared || !oauth2Store.getCredentialsForCollection(grant)) {
        grant.cleared = true;
      }
    }
  });
};

export const getStoredOauth2Credentials = ({ collectionUid, url, credentialsId }: {
  collectionUid: string;
  url: string;
  credentialsId: string;
}): Record<string, unknown> | null => {
  const key = { collectionUid, url, credentialsId };
  if (pendingClear(key) || credentialWrites.has(credentialKey(key))) return null;
  try {
    return oauth2Store.getCredentialsForCollection({ collectionUid, url, credentialsId }) as Record<string, unknown> | null;
  } catch {
    return null;
  }
};


export const isTokenExpired = (credentials: Record<string, unknown> | null): boolean => {
  if (!credentials?.access_token) {
    return true;
  }
  if (!credentials?.expires_in || !credentials.created_at) {
    return false;
  }
  const expiryTime = (credentials.created_at as number) + (credentials.expires_in as number) * 1000;
  return Date.now() > expiryTime;
};


export const generateCodeVerifier = (): string => {
  return crypto.randomBytes(22).toString('hex');
};

// Uses the user-configured state as-is if set, otherwise a cryptographically random value.
export const generateOAuthState = (userState?: string): string => {
  const trimmedUserState = userState?.trim();
  return trimmedUserState ? trimmedUserState : crypto.randomBytes(16).toString('hex')
};

export const generateCodeChallenge = (codeVerifier: string): string => {
  const hash = crypto.createHash('sha256');
  hash.update(codeVerifier);
  return hash.digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
};


export const applyAdditionalParameters = (
  requestConfig: { url: string; headers: Record<string, string> },
  data: Record<string, string>,
  params: OAuthAdditionalParameter[] = []
): void => {
  params.forEach((param) => {
    if (!param.enabled || !param.name) return;

    switch (param.sendIn) {
      case 'headers':
        requestConfig.headers[param.name] = param.value || '';
        break;
      case 'queryparams':
        try {
          const url = new URL(requestConfig.url);
          url.searchParams.append(param.name, param.value || '');
          requestConfig.url = url.href;
        } catch {
          console.error('invalid token/refresh url', requestConfig.url);
        }
        break;
      case 'body':
        data[param.name] = param.value || '';
        break;
    }
  });
};


const safeParseJSONBuffer = (data: unknown): Record<string, unknown> | null => {
  try {
    const str = Buffer.isBuffer(data) ? data.toString() : data;
    return typeof str === 'string' ? JSON.parse(str) : str as Record<string, unknown>;
  } catch {
    return null;
  }
};


const fetchTokenFromUrl = async (
  requestConfig: TokenRequestConfig,
  resolveCertsAndProxyConfig?: ResolveCertsAndProxyConfig,
  exchange?: ExchangeInput,
  callerSignal?: AbortSignal,
  onExchangeStarted?: () => void
): Promise<{ credentials: Record<string, unknown> | null; requestDetails: Record<string, unknown> }> => {
  let requestDetails: Record<string, unknown> = { request: {}, response: {} };
  let parsedResponseData: Record<string, unknown> | null = null;
  let instance: ReturnType<typeof createAxiosInstance> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutController = new AbortController();
  const abort = () => timeoutController.abort(new CanceledError());
  let httpError: AxiosError | undefined;
  let exchangeStarted = false;
  callerSignal?.addEventListener('abort', abort, { once: true });

  try {
    if (callerSignal?.aborted) {
      abort();
      throw new CanceledError();
    }
    const configuredTimeout = preferencesUtil.getRequestTimeout();
    const timeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? Math.min(Math.ceil(configuredTimeout), MAX_TOKEN_REQUEST_TIMEOUT_MS) : DEFAULT_TOKEN_REQUEST_TIMEOUT_MS;
    const deadline = createRequestDeadline(timeout)!;
    const signal = timeoutController.signal;
    timer = setTimeout(() => timeoutController.abort(requestTimeoutError(timeout)), timeout);
    const certsAndProxyConfig = resolveCertsAndProxyConfig && await waitForProxyResolution(
      () => resolveCertsAndProxyConfig(requestConfig.url, signal), signal, deadline
    );
    // System mode resolves each hop inside Axios. Only compare completed
    // routes, and never infer equivalence for an opaque host-managed route.
    const system = certsAndProxyConfig?.proxyMode === 'system';
    const fingerprint = exchange && (!resolveCertsAndProxyConfig || certsAndProxyConfig?.httpsAgentRequestFields)
      ? transportFingerprint(certsAndProxyConfig) : undefined;
    if (exchange && fingerprint && !system) {
      exchange.transport = fingerprint;
    }
    const routes = system && fingerprint ? crypto.createHmac('sha256', transportFingerprintKey).update(fingerprint) : undefined;
    let routed = false;
    let opaque = false;
    instance = createAxiosInstance({
      ...(certsAndProxyConfig && axiosOptionsFromCertsAndProxyConfig(certsAndProxyConfig)),
      timeout,
      onSystemRoute: (route) => {
        routed = true;
        opaque ||= route.kind === 'vscode-managed';
        routes?.update(JSON.stringify(route.kind === 'proxy' ? route.url.href : route.kind));
      },
      disableCookies: true
    });
    const config: AxiosRequestConfig = { ...requestConfig, timeout: Math.ceil(remainingRequestTime(deadline)), signal };
    let response: AxiosResponse;
    try {
      response = await waitForProxyResolution(() => {
        // Preparation is cancellable. Once the bounded token transaction
        // starts, finish it independently: a provider may consume a grant or
        // rotate a refresh token before the response arrives.
        if (callerSignal?.aborted) {
          throw new CanceledError();
        }
        exchangeStarted = true;
        callerSignal?.removeEventListener('abort', abort);
        onExchangeStarted?.();
        return instance!(config);
      }, signal, deadline);
    } catch (error) {
      httpError = error as AxiosError;
      if (!httpError?.response) {
        throw error;
      }
      response = httpError.response;
    }
    if (exchange && routed && routes) {
      exchange.systemPolicy = fingerprint;
      if (!opaque) {
        exchange.transport = routes.digest('hex');
      }
    }
    // Buffered responses are already consumed, but the request can still be
    // sending. Bound that remaining wait even if a custom transport detached
    // its timer on response headers, and do not persist a token on upload failure.
    await waitForOutgoingRequest(response.request, signal, deadline);
    remainingRequestTime(deadline);
    signal.throwIfAborted();
    if (httpError) {
      throw httpError;
    }
    const decoded = safeParseJSONBuffer(response.data);
    remainingRequestTime(deadline);
    signal.throwIfAborted();
    parsedResponseData = decoded;
    requestDetails = {
      request: {
        url: requestConfig.url,
        headers: requestConfig.headers,
        data: requestConfig.data,
        method: 'POST'
      },
      response: {
        url: response.config?.url,
        headers: response.headers,
        data: parsedResponseData,
        status: response.status,
        statusText: response.statusText
      },
      requestId: Date.now().toString(),
      fromCache: false,
      completed: true
    };
  } catch (error: unknown) {
    if (!exchangeStarted && callerSignal?.aborted) throw new CanceledError();
    const failure = (timeoutController.signal.aborted ? timeoutController.signal.reason : error) as AxiosError;
    // Stop a pending upload on timeout, but retain a complete server rejection
    // for classification (especially invalid_grant on a refresh request).
    if (!timeoutController.signal.aborted &&
        (failure?.code === AxiosError.ECONNABORTED || failure?.code === AxiosError.ETIMEDOUT)) {
      timeoutController.abort(failure);
    }
    const axiosError = httpError?.response ? httpError : failure;
    if (axiosError?.response) {
      const errorData = safeParseJSONBuffer(axiosError.response.data);
      requestDetails = {
        request: {
          url: requestConfig.url,
          headers: requestConfig.headers,
          data: requestConfig.data,
          method: 'POST'
        },
        response: {
          url: axiosError.response.config?.url,
          headers: axiosError.response.headers,
          data: errorData,
          status: axiosError.response.status,
          statusText: axiosError.response.statusText,
          error: errorData
        },
        requestId: Date.now().toString(),
        fromCache: false,
        completed: true
      };
      // Error responses must never be accepted as successful credentials.
      parsedResponseData = errorData?.error ? errorData : null;
    } else {
      requestDetails = {
        request: {
          url: requestConfig.url,
          headers: requestConfig.headers,
          data: requestConfig.data
        },
        response: {
          status: '-',
          statusText: axiosError?.code || 'Unknown error',
          headers: {},
          data: null
        },
        requestId: Date.now().toString(),
        fromCache: false,
        completed: true
      };
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', abort);
    instance?.dispose();
  }

  if (!exchangeStarted && callerSignal?.aborted) throw new CanceledError();
  return { credentials: parsedResponseData, requestDetails };
};


// The authorize redirect and callback happen in the system browser, so there is no real
// response to record — only what Bruno opened and what it got back. It's used for showing in timeline
const buildBrowserStepDetails = (url: string, statusText: string, data: Record<string, unknown> | null = null): Record<string, unknown> => ({
  request: { url, method: 'GET', headers: {} },
  response: { status: '-', statusText, headers: {}, data },
  requestId: Date.now().toString(),
  fromCache: false,
  completed: true
});

const buildBaseRequestConfig = (url: string): TokenRequestConfig => ({
  method: 'POST',
  url,
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    'Accept': 'application/json'
  },
  data: '',
  responseType: 'arraybuffer'
});

const applyBasicAuthHeader = (headers: Record<string, string>, clientId: string, clientSecret?: string | null): void => {
  const secret = clientSecret ?? '';
  headers['Authorization'] = `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;
};

const applyClientCredentialsToData = (
  data: Record<string, string>,
  clientId: string,
  clientSecret: string | undefined | null,
  credentialsPlacement: string
): void => {
  if (credentialsPlacement !== 'basic_auth_header') {
    data.client_id = clientId;
  }
  if (clientSecret && clientSecret.trim() !== '' && credentialsPlacement !== 'basic_auth_header') {
    data.client_secret = clientSecret;
  }
};


// Reuse a valid winner for concurrent requests. Keep the completed HTTP
// exchange in the initiating timeline without publishing its stale token.
const supersededGrant = (
  key: CredentialKey, debugInfo: OAuth2TokenResult['debugInfo'], current?: Record<string, unknown>
): OAuth2TokenResult => {
  const credentials = current && !isTokenExpired(current) ? current : null;

  // A concurrent refresh can supply the authoritative snapshot to a second
  // webview. Only a diagnostic without credentials leaves the viewer alone.
  return { ...key, credentials, debugInfo,
    ...(!credentials && { credentialsRetained: true, error: 'OAuth2 credentials changed during token exchange' }) };
};

// A refresh or fallback can overlap a manual token acquisition. A failed
// exchange can only invalidate the version it originally attempted to use.
const sameCredentials = (current: Record<string, unknown>, previous: Record<string, unknown>): boolean =>
  current.created_at === previous.created_at && current.access_token === previous.access_token &&
  current.refresh_token === previous.refresh_token;

const credentialsReplaced = (key: CredentialKey, previous: Record<string, unknown>): boolean => {
  const current = getStoredOauth2Credentials(key);

  return !!current && !sameCredentials(current, previous);
};

const resolveStoredCredentials = async ({
  pending,
  collectionUid,
  url,
  credentialsId,
  autoRefreshToken,
  autoFetchToken,
  requestCopy,
  forceFetch,
  resolveCertsAndProxyConfig
}: {
  pending: PendingGrant;
  collectionUid: string;
  url: string;
  credentialsId: string;
  autoRefreshToken?: boolean;
  autoFetchToken?: boolean;
  requestCopy?: Record<string, unknown>;
  forceFetch: boolean;
  resolveCertsAndProxyConfig?: ResolveCertsAndProxyConfig;
}): Promise<{
  shouldFetch: boolean;
  result?: OAuth2TokenResult;
  invalidated?: Record<string, unknown>;
  debugInfo?: OAuth2TokenResult['debugInfo'];
}> => {
  const key = { collectionUid, url, credentialsId };
  while (hasPendingCredentialWrite(key)) {
    await waitForCredentialPersistence(key, pending.signal);
  }
  if (pending.cleared) {
    return { shouldFetch: false, result: supersededGrant(key, undefined) };
  }
  if (forceFetch) {
    return { shouldFetch: true };
  }
  if (hasFailedCredentialWrite(key)) {
    return { shouldFetch: false, result: { collectionUid, url, credentialsId, credentials: null, credentialsRetained: true, error: CREDENTIAL_STORAGE_ERROR } };
  }

  const storedCredentials = getStoredOauth2Credentials({ collectionUid, url, credentialsId });

  if (storedCredentials) {
    if (!isTokenExpired(storedCredentials)) {
      return { shouldFetch: false, result: { collectionUid, url, credentials: storedCredentials, credentialsId } };
    }

    pending.renewing = true;
    if (autoRefreshToken && storedCredentials.refresh_token && requestCopy) {
      try {
        const refreshed = await refreshOauth2Token({ requestCopy, collectionUid, resolveCertsAndProxyConfig, signal: pending.signal });
        // A stopped request must not start a fallback exchange. Return the
        // completed refresh outcome for independent cache reconciliation.
        if (pending.signal?.aborted) {
          return { shouldFetch: false, result: refreshed };
        }
        if (pending.cleared) {
          return { shouldFetch: false, result: supersededGrant(key, refreshed.debugInfo) };
        }
        if (!refreshed.credentials && autoFetchToken && !refreshed.superseded && refreshed.error !== CREDENTIAL_STORAGE_ERROR) {
          const invalidated = refreshed.url === url && refreshed.credentialsRetained === false ? storedCredentials : undefined;

          return { shouldFetch: true, invalidated, debugInfo: refreshed.debugInfo };
        }

        return { shouldFetch: false, result: refreshed };
      } catch {
        if (pending.signal?.aborted) throw new CanceledError();
        if (autoFetchToken) {
          return { shouldFetch: true };
        }

        return { shouldFetch: false, result: { collectionUid, url, credentials: null, credentialsId, credentialsRetained: true } };
      }
    } else if (autoRefreshToken && !storedCredentials.refresh_token) {
      if (autoFetchToken) {
        if (!await clearCredentialWrite(key, storedCredentials)) {
          return { shouldFetch: false, result: automaticClearFailure(key, storedCredentials) };
        }
        if (grantCancelled(pending)) return { shouldFetch: false, result: supersededGrant(key, undefined) };

        return { shouldFetch: true, invalidated: storedCredentials };
      }

      return { shouldFetch: false, result: { collectionUid, url, credentials: storedCredentials, credentialsId } };
    } else if (!autoRefreshToken && autoFetchToken) {
      if (!await clearCredentialWrite(key, storedCredentials)) {
        return { shouldFetch: false, result: automaticClearFailure(key, storedCredentials) };
      }
      if (grantCancelled(pending)) return { shouldFetch: false, result: supersededGrant(key, undefined) };

      return { shouldFetch: true, invalidated: storedCredentials };
    }

    // No auto-refresh, no auto-fetch: return expired token
    return { shouldFetch: false, result: { collectionUid, url, credentials: storedCredentials, credentialsId } };
  }

  // No stored credentials
  if (autoFetchToken) return { shouldFetch: true };
  return { shouldFetch: false, result: { collectionUid, url, credentials: null, credentialsId } };
};

// A server can echo credentials in either OAuth error field. Only forward
// recognized codes to notifications and logs. Keep the exchange on its timeline.
const tokenErrorCodes = new Set([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client',
  'unsupported_grant_type', 'invalid_scope', 'access_denied', 'server_error',
  'temporarily_unavailable', 'authorization_pending', 'slow_down', 'expired_token'
]);
const tokenError = (code: unknown, fallback: string): string =>
  typeof code === 'string' && tokenErrorCodes.has(code) ? code : fallback;

// Client credentials, password and authorization code share the same
// persistence rules. Refresh handles invalid_grant separately.
const exchangeToken = async (
  requestConfig: TokenRequestConfig, resolveSettings: ResolveCertsAndProxyConfig | undefined,
  pending: PendingGrant,
  { collectionUid, url, credentialsId, invalidated, debugInfo = { data: [] } }: CredentialKey & {
    invalidated?: Record<string, unknown>;
    debugInfo?: OAuth2TokenResult['debugInfo'];
  }
): Promise<OAuth2TokenResult> => {
  const key = { collectionUid, url, credentialsId };
  if (grantCancelled(pending)) {
    return supersededGrant(key, debugInfo);
  }
  const exchange: ExchangeInput = { request: requestConfig };
  pending.exchange = exchange;
  const { credentials, requestDetails } = await fetchTokenFromUrl(requestConfig, resolveSettings, exchange, pending.signal,
    () => { pending.signal = undefined; });
  debugInfo.data.push(requestDetails);
  while (hasPendingCredentialWrite(key)) {
    await waitForCredentialPersistence(key, pending.signal);
  }
  if (grantCancelled(pending)) {
    return supersededGrant(key, debugInfo, equivalentWinner(pending, getStoredOauth2Credentials(key)));
  }
  const result = { ...key, debugInfo };
  if (!credentials?.access_token || credentials.error) {
    const error = tokenError(credentials?.error, 'OAuth2 token exchange failed');
    const credentialsRetained = !invalidated || credentialsReplaced(result, invalidated);

    return { ...result, credentials: null, error, credentialsRetained };
  }
  if (pending.replaced) {
    return pending.manualFetch ? supersededGrant(key, debugInfo) : { ...result, credentials, credentialsRetained: true };
  }
  const saved = await persistOauth2Credentials({ ...key, credentials }, undefined, exchange, pending);
  if (pending.cleared || pending.replaced) {
    await waitForCredentialPersistence(key, pending.signal);
    return supersededGrant(key, debugInfo, pending.manualFetch ? undefined : equivalentWinner(pending, getStoredOauth2Credentials(key)));
  }
  if (!saved) {
    return { ...result, credentials: null, error: CREDENTIAL_STORAGE_ERROR,
      credentialsRetained: !invalidated || credentialsReplaced(key, invalidated) };
  }

  return { ...result, credentials };
};

export const getOAuth2TokenUsingClientCredentials = trackGrant(async ({ request, collectionUid, forceFetch = false, resolveCertsAndProxyConfig }, pending) => {
  const oAuth = (request.oauth2 || {}) as OAuth2;
  const {
    clientId,
    clientSecret,
    scope,
    credentialsPlacement = 'basic_auth_header',
    credentialsId = 'default',
    autoRefreshToken,
    autoFetchToken,
    additionalParameters
  } = oAuth;
  const url = oAuth.accessTokenUrl;

  if (!url) {
    return { error: 'Access Token URL is required for OAuth2 client credentials flow', credentials: null, credentialsRetained: true, url: url || '', credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!clientId) {
    return { error: 'Client ID is required for OAuth2 client credentials flow', credentials: null, credentialsRetained: true, url, credentialsId: credentialsId || 'default', collectionUid };
  }

  const resolved = await resolveStoredCredentials({
    pending, collectionUid, url, credentialsId: credentialsId || 'default',
    autoRefreshToken: autoRefreshToken ?? undefined,
    autoFetchToken: autoFetchToken ?? undefined,
    requestCopy: request, forceFetch, resolveCertsAndProxyConfig
  });
  if (!resolved.shouldFetch && resolved.result) return resolved.result;

  // Fetch new token
  const requestConfig = buildBaseRequestConfig(url);
  if (credentialsPlacement === 'basic_auth_header') {
    applyBasicAuthHeader(requestConfig.headers, clientId, clientSecret);
  }

  const data: Record<string, string> = { grant_type: 'client_credentials' };
  applyClientCredentialsToData(data, clientId, clientSecret, credentialsPlacement || 'basic_auth_header');
  if (scope && scope.trim() !== '') data.scope = scope;

  if (additionalParameters?.token?.length) {
    applyAdditionalParameters(requestConfig, data, additionalParameters.token as OAuthAdditionalParameter[]);
  }
  requestConfig.data = qs.stringify(data);

  return exchangeToken(requestConfig, resolveCertsAndProxyConfig, pending, {
    collectionUid, url, credentialsId: credentialsId || 'default', invalidated: resolved.invalidated, debugInfo: resolved.debugInfo
  });
});

export const getOAuth2TokenUsingPasswordCredentials = trackGrant(async ({ request, collectionUid, forceFetch = false, resolveCertsAndProxyConfig }, pending) => {
  const oAuth = (request.oauth2 || {}) as OAuth2;
  const {
    username,
    password,
    clientId,
    clientSecret,
    scope,
    credentialsPlacement = 'basic_auth_header',
    credentialsId = 'default',
    autoRefreshToken,
    autoFetchToken,
    additionalParameters
  } = oAuth;
  const url = oAuth.accessTokenUrl;

  if (!url) {
    return { error: 'Access Token URL is required for OAuth2 password credentials flow', credentials: null, credentialsRetained: true, url: url || '', credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!username) {
    return { error: 'Username is required for OAuth2 password credentials flow', credentials: null, credentialsRetained: true, url, credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!password) {
    return { error: 'Password is required for OAuth2 password credentials flow', credentials: null, credentialsRetained: true, url, credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!clientId) {
    return { error: 'Client ID is required for OAuth2 password credentials flow', credentials: null, credentialsRetained: true, url, credentialsId: credentialsId || 'default', collectionUid };
  }

  const resolved = await resolveStoredCredentials({
    pending, collectionUid, url, credentialsId: credentialsId || 'default',
    autoRefreshToken: autoRefreshToken ?? undefined,
    autoFetchToken: autoFetchToken ?? undefined,
    requestCopy: request, forceFetch, resolveCertsAndProxyConfig
  });
  if (!resolved.shouldFetch && resolved.result) return resolved.result;

  // Fetch new token
  const requestConfig = buildBaseRequestConfig(url);
  if (credentialsPlacement === 'basic_auth_header') {
    applyBasicAuthHeader(requestConfig.headers, clientId, clientSecret);
  }

  const data: Record<string, string> = {
    grant_type: 'password',
    username,
    password
  };
  applyClientCredentialsToData(data, clientId, clientSecret, credentialsPlacement || 'basic_auth_header');
  if (scope && scope.trim() !== '') data.scope = scope;

  if (additionalParameters?.token?.length) {
    applyAdditionalParameters(requestConfig, data, additionalParameters.token as OAuthAdditionalParameter[]);
  }
  requestConfig.data = qs.stringify(data);

  return exchangeToken(requestConfig, resolveCertsAndProxyConfig, pending, {
    collectionUid, url, credentialsId: credentialsId || 'default', invalidated: resolved.invalidated, debugInfo: resolved.debugInfo
  });
});


export class OAuth2AuthorizationError extends Error {
  constructor(readonly update: OAuth2TokenResult) {
    super(update.error);
  }
}

export const getOAuth2TokenUsingAuthorizationCode = trackGrant(async ({ request, collectionUid, forceFetch = false, resolveCertsAndProxyConfig }, pending) => {
  const oAuth = (request.oauth2 || {}) as OAuth2;
  const {
    clientId,
    clientSecret,
    callbackUrl,
    scope,
    state,
    pkce,
    credentialsPlacement = 'basic_auth_header',
    authorizationUrl,
    credentialsId = 'default',
    autoRefreshToken,
    autoFetchToken,
    additionalParameters
  } = oAuth;
  // Bruno's hosted callback page.
  const effectiveCallbackUrl = BRUNO_OAUTH2_CALLBACK_URL;
  const url = oAuth.accessTokenUrl;

  if (!authorizationUrl) {
    return { error: 'Authorization URL is required for OAuth2 authorization code flow', credentials: null, credentialsRetained: true, url: url || '', credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!url) {
    return { error: 'Access Token URL is required for OAuth2 authorization code flow', credentials: null, credentialsRetained: true, url: authorizationUrl, credentialsId: credentialsId || 'default', collectionUid };
  }
  if (!clientId) {
    return { error: 'Client ID is required for OAuth2 authorization code flow', credentials: null, credentialsRetained: true, url, credentialsId: credentialsId || 'default', collectionUid };
  }

  const resolved = await resolveStoredCredentials({
    pending, collectionUid, url, credentialsId: credentialsId || 'default',
    autoRefreshToken: autoRefreshToken ?? undefined,
    autoFetchToken: autoFetchToken ?? undefined,
    requestCopy: request, forceFetch, resolveCertsAndProxyConfig
  });
  if (!resolved.shouldFetch && resolved.result) return resolved.result;

  if (grantCancelled(pending)) {
    return supersededGrant({ collectionUid, url, credentialsId: credentialsId || 'default' }, resolved.debugInfo);
  }
  // Generate PKCE values
  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;
  if (pkce) {
    codeVerifier = generateCodeVerifier();
    codeChallenge = generateCodeChallenge(codeVerifier);
  }

  // Open browser and wait for authorization code
  let authResult: AuthorizationResult;
  try {
    authResult = await getOAuth2AuthorizationCode({
      authorizationUrl,
      callbackUrl: effectiveCallbackUrl,
      clientId,
      scope: scope || undefined,
      state: generateOAuthState(state),
      pkce: pkce || false,
      codeChallenge,
      additionalParameters: additionalParameters?.authorization as OAuthAdditionalParameter[] || undefined,
      ...(pending.signal && { signal: pending.signal })
    });
  } catch (cause) {
    if (pending.signal?.aborted) throw new CanceledError();
    if (!resolved.debugInfo && !resolved.invalidated) {
      throw cause;
    }
    const key = { collectionUid, url, credentialsId: credentialsId || 'default' };
    // Only fixed host-generated messages may leave the authorization helper.
    // Provider callback descriptions and arbitrary exception text may contain secrets.
    const safeBrowserErrors = new Set([
      'Authorization was cancelled by user',
      'OAuth2 authorization timed out after 5 minutes',
      'Failed to open authorization URL in system browser',
      'OAuth2 state mismatch: the returned state does not match the issued state.'
    ]);
    const error = cause instanceof Error && safeBrowserErrors.has(cause.message)
      ? cause.message : 'OAuth2 browser authorization failed';
    // Keep browser failure separate without exposing authorization URL parameters.
    const debugInfo = { data: [...(resolved.debugInfo?.data ?? []), buildBrowserStepDetails('Browser authorization', error)] };
    throw new OAuth2AuthorizationError({ ...key, error, credentials: null, debugInfo,
      credentialsRetained: pending.replaced || !resolved.invalidated || credentialsReplaced(key, resolved.invalidated) });
  }

  const debugInfo = resolved.debugInfo ?? { data: [] as unknown[] };
  if (authResult.authorizeUrl) {
    debugInfo.data.push(buildBrowserStepDetails(authResult.authorizeUrl, ''));
  }
  if (authResult.callbackUri) {
    const callbackParams = Object.fromEntries(new URL(authResult.callbackUri).searchParams);
    debugInfo.data.push(buildBrowserStepDetails(authResult.callbackUri, '', callbackParams));
  }

  if (!authResult.authorizationCode) {
    const key = { collectionUid, url, credentialsId: credentialsId || 'default' };
    const credentialsRetained = !resolved.invalidated || credentialsReplaced(key, resolved.invalidated);

    return { ...key, error: 'No authorization code received', credentials: null, credentialsRetained, debugInfo };
  }

  // Exchange authorization code for token
  const requestConfig = buildBaseRequestConfig(url);
  if (credentialsPlacement === 'basic_auth_header') {
    applyBasicAuthHeader(requestConfig.headers, clientId, clientSecret);
  }

  const data: Record<string, string> = {
    grant_type: 'authorization_code',
    code: authResult.authorizationCode,
    redirect_uri: effectiveCallbackUrl
  };
  applyClientCredentialsToData(data, clientId, clientSecret, credentialsPlacement || 'basic_auth_header');
  if (pkce && codeVerifier) {
    data.code_verifier = codeVerifier;
  }

  if (additionalParameters?.token?.length) {
    applyAdditionalParameters(requestConfig, data, additionalParameters.token as OAuthAdditionalParameter[]);
  }
  requestConfig.data = qs.stringify(data);

  return exchangeToken(requestConfig, resolveCertsAndProxyConfig, pending, {
    collectionUid, url, credentialsId: credentialsId || 'default', invalidated: resolved.invalidated, debugInfo
  });
});


export const getOAuth2TokenUsingImplicitGrant = trackGrant(async ({ request, collectionUid, forceFetch = false }, pending) => {
  const oAuth = (request.oauth2 || {}) as OAuth2;
  const {
    authorizationUrl,
    clientId,
    scope,
    state,
    callbackUrl,
    credentialsId = 'default',
    autoFetchToken,
    additionalParameters
  } = oAuth;

  const effectiveCallbackUrl = BRUNO_OAUTH2_CALLBACK_URL;

  if (!authorizationUrl) {
    return { error: 'Authorization URL is required for OAuth2 implicit flow', credentials: null, credentialsRetained: true, url: authorizationUrl || '', credentialsId: credentialsId || 'default', collectionUid };
  }

  const key = { collectionUid, url: authorizationUrl, credentialsId: credentialsId || 'default' };
  while (hasPendingCredentialWrite(key)) {
    await waitForCredentialPersistence(key, pending.signal);
  }
  if (grantCancelled(pending)) return supersededGrant(key, undefined);
  if (!forceFetch && hasFailedCredentialWrite(key)) {
    return { ...key, credentials: null, credentialsRetained: true, error: CREDENTIAL_STORAGE_ERROR };
  }
  // Check stored credentials
  let invalidated: Record<string, unknown> | undefined;
  if (!forceFetch) {
    const stored = getStoredOauth2Credentials({ collectionUid, url: authorizationUrl, credentialsId: credentialsId || 'default' });
    if (stored) {
      if (!isTokenExpired(stored)) {
        return { collectionUid, url: authorizationUrl, credentials: stored, credentialsId: credentialsId || 'default' };
      }
      // Expired — implicit flow has no refresh tokens
      if (autoFetchToken) {
        pending.renewing = true;
        if (!await clearCredentialWrite(key, stored)) {
          return automaticClearFailure(key, stored);
        }
        if (grantCancelled(pending)) return supersededGrant(key, undefined);
        invalidated = stored;
      } else {
        return { collectionUid, url: authorizationUrl, credentials: stored, credentialsId: credentialsId || 'default' };
      }
    } else if (!autoFetchToken) {
      return { collectionUid, url: authorizationUrl, credentials: null, credentialsId: credentialsId || 'default' };
    }
  }

  // Open browser for implicit flow
  const authResult: AuthorizationResult = await getOAuth2ImplicitToken({
    authorizationUrl,
    callbackUrl: effectiveCallbackUrl,
    clientId: clientId || '',
    scope: scope || undefined,
    state: generateOAuthState(state),
    additionalParameters: additionalParameters?.authorization as OAuthAdditionalParameter[] || undefined,
    ...(pending.signal && { signal: pending.signal })
  });

  // The browser has delivered an issued token. Finish its guarded
  // persistence even if the destination request is stopped.
  if (authResult.implicitTokens?.access_token) {
    pending.signal = undefined;
  }
  while (hasPendingCredentialWrite(key)) {
    await waitForCredentialPersistence(key, pending.signal);
  }
  if (grantCancelled(pending)) {
    return supersededGrant(key, undefined);
  }
  if (!authResult.implicitTokens?.access_token) {
    const key = { collectionUid, url: authorizationUrl, credentialsId: credentialsId || 'default' };
    const credentialsRetained = !invalidated || credentialsReplaced(key, invalidated);

    return { ...key, error: 'No access token received from authorization server', credentials: null, credentialsRetained };
  }

  const credentials: Record<string, unknown> = {
    access_token: authResult.implicitTokens.access_token,
    token_type: authResult.implicitTokens.token_type || 'Bearer',
    state: authResult.implicitTokens.state || '',
    ...(authResult.implicitTokens.expires_in ? { expires_in: parseInt(authResult.implicitTokens.expires_in) } : {}),
    ...(authResult.implicitTokens.scope ? { scope: authResult.implicitTokens.scope } : {}),
    created_at: Date.now()
  };

  if (pending.replaced) {
    return pending.manualFetch ? supersededGrant(key, undefined) : { ...key, credentials, credentialsRetained: true };
  }
  const saved = await persistOauth2Credentials({ ...key, credentials }, undefined, undefined, pending);
  if (pending.cleared || pending.replaced) return supersededGrant(key, undefined);
  if (!saved) {
    return { ...key, credentials: null, error: CREDENTIAL_STORAGE_ERROR,
      credentialsRetained: !invalidated || credentialsReplaced(key, invalidated) };
  }
  return { ...key, credentials };
}, 'authorizationUrl');


export const refreshOauth2Token = async ({ requestCopy, collectionUid, resolveCertsAndProxyConfig, signal }: {
  requestCopy: Record<string, unknown>;
  collectionUid: string;
  resolveCertsAndProxyConfig?: ResolveCertsAndProxyConfig;
  signal?: AbortSignal;
}): Promise<OAuth2TokenResult & { superseded?: boolean }> => {
  const oAuth = (requestCopy.oauth2 || {}) as OAuth2;
  const { clientId, clientSecret, credentialsId = 'default', credentialsPlacement, additionalParameters } = oAuth;
  // The token viewer and the original grant use the access-token URL as
  // the credential key. A separate refresh URL only changes the HTTP target.
  const url = oAuth.accessTokenUrl || oAuth.refreshTokenUrl;

  if (!url) {
    return { collectionUid, url: '', credentials: null, credentialsId: credentialsId || 'default', credentialsRetained: true, error: 'Token URL is required for OAuth2 refresh' };
  }

  const key = { collectionUid, url, credentialsId: credentialsId || 'default' };
  const pending: PendingGrant = { ...key, signal };
  pendingGrants.add(pending);
  try {
    if (signal?.aborted) throw new CanceledError();
    while (hasPendingCredentialWrite(key)) {
      await waitForCredentialPersistence(key, pending.signal);
    }
    if (pending.cleared) return { ...supersededGrant(key, undefined), superseded: true };
    if (hasFailedCredentialWrite(key)) {
      return { ...key, credentials: null, credentialsRetained: true, error: CREDENTIAL_STORAGE_ERROR };
    }
    // A save completed before this refresh chose its input, so it is the
    // baseline, not a competing replacement of an already running exchange.
    pending.replaced = false;
    pending.winner = undefined;
    const credentials = getStoredOauth2Credentials(key);
    if (!credentials?.refresh_token) {
      const cleared = await clearCredentialWrite(key, credentials);
      if (!cleared) return automaticClearFailure(key, credentials);
      return { ...key, credentials: null, credentialsRetained: false };
    }

    const requestConfig = buildBaseRequestConfig(oAuth.refreshTokenUrl || url);
    if (credentialsPlacement === 'basic_auth_header' && clientId) {
      applyBasicAuthHeader(requestConfig.headers, clientId, clientSecret);
    }

    const data: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: credentials.refresh_token as string
    };
    if (clientId) {
      applyClientCredentialsToData(data, clientId, clientSecret, credentialsPlacement || 'basic_auth_header');
    }

    if (additionalParameters?.refresh?.length) {
      applyAdditionalParameters(requestConfig, data, additionalParameters.refresh as OAuthAdditionalParameter[]);
    }
    requestConfig.data = qs.stringify(data);

    const refresh: RefreshInput = {
      grant: {
        grantType: oAuth.grantType, clientId: oAuth.clientId, clientSecret: oAuth.clientSecret,
        scope: oAuth.scope, username: oAuth.username, password: oAuth.password,
        authorizationUrl: oAuth.authorizationUrl, callbackUrl: oAuth.callbackUrl, pkce: oAuth.pkce, state: oAuth.state
      },
      request: requestConfig, previous: credentials
    };
    pending.refresh = refresh;
    const { credentials: newCredentials, requestDetails } = await fetchTokenFromUrl(requestConfig, resolveCertsAndProxyConfig, refresh, signal,
      () => { pending.signal = undefined; });
    while (hasPendingCredentialWrite(key)) {
      await waitForCredentialPersistence(key, pending.signal);
    }
    if (pending.signal?.aborted) throw new CanceledError();
    const debugInfo = { data: [requestDetails] };

    // A manual clear or a newer grant takes precedence over this exchange.
    // Block auto-fetch too, or it could immediately recreate the cleared key.
    // A failed competing save did not replace the last acknowledged grant.
    const current = oauth2Store.getCredentialsForCollection(key) as Record<string, unknown> | null;
    const unchanged = current ? sameCredentials(current, credentials)
      : !!newCredentials?.access_token && !newCredentials.error && matchesInvalidatedGrant(refresh, pending.invalidatedByPeer);
    if (pending.cleared || pending.replaced || !unchanged) {
      const winner = equivalentWinner(pending, current);
      if (!refresh.transport && !newCredentials && !pending.cleared) {
        return { ...key, credentials: null, credentialsRetained: true, error: 'OAuth2 token refresh failed', debugInfo, superseded: true };
      }

      return { ...supersededGrant(key, debugInfo, winner), superseded: true };
    }
    if (!newCredentials?.access_token || newCredentials.error) {
      // A failed exchange (including timeout) does not establish that the
      // stored refresh token is invalid. Only invalid_grant confirms that.
      const credentialsRetained = newCredentials?.error !== 'invalid_grant';
      if (!credentialsRetained) {
        // A rotating provider can reject the second use of the same token
        // before the first successful response arrives. Only a matching
        // exchange may outlive this internal clear. Manual clears still win.
        for (const peer of pendingGrants) {
          if (peer.collectionUid === collectionUid && peer.url === url && peer.credentialsId === key.credentialsId &&
              peer.refresh) {
            // A peer still loading its settings must prove equivalence before
            // restoring a credential removed by this internal invalidation.
            peer.invalidatedByPeer = refresh;
          }
        }
        if (!await clearCredentialWrite(key, credentials)) {
          return automaticClearFailure(key, credentials, debugInfo);
        }
        if (pending.cleared) {
          return { ...supersededGrant(key, debugInfo), superseded: true };
        }
      }

      return { collectionUid, url, credentials: null, credentialsId: credentialsId || 'default', credentialsRetained,
        error: tokenError(newCredentials?.error, 'OAuth2 token refresh failed'), debugInfo };
    }

    // A refresh response need not rotate the refresh token. Keep it on the
    // same grant so the next expiry can use it again.
    const refreshed = { ...newCredentials, refresh_token: newCredentials.refresh_token || credentials.refresh_token };
    const saved = await persistOauth2Credentials({ ...key, credentials: refreshed }, refresh, undefined, pending, current);
    // Clear may have started while the rotated token was being persisted.
    while (hasPendingCredentialWrite(key)) {
      await waitForCredentialPersistence(key, pending.signal);
    }
    if (pending.cleared || pending.replaced) {
      await waitForCredentialPersistence(key, pending.signal);
      return { ...supersededGrant(key, debugInfo, equivalentWinner(pending, getStoredOauth2Credentials(key))), superseded: true };
    }
    if (!saved) {
      const latest = oauth2Store.getCredentialsForCollection(key) as Record<string, unknown> | null;
      if (!hasFailedCredentialWrite(key) && !isDeepStrictEqual(latest, current)) {
        return { ...supersededGrant(key, debugInfo), superseded: true };
      }
      return { ...key, credentials: null, credentialsRetained: Boolean(current), error: CREDENTIAL_STORAGE_ERROR, debugInfo };
    }
    return { ...key, credentials: refreshed, debugInfo };
  } finally {
    pendingGrants.delete(pending);
  }
};


export const placeOAuth2Token = (
  request: { headers?: Record<string, string>; url?: string },
  credentials: Record<string, unknown>,
  oauth2Config: OAuth2
): void => {
  const { tokenPlacement, tokenHeaderPrefix = 'Bearer', tokenQueryKey = 'access_token' } = oauth2Config;
  const tokenSource = oauth2Config.tokenSource || 'access_token';
  const tokenValue = tokenSource === 'id_token'
    ? (credentials.id_token as string)
    : (credentials.access_token as string);

  if (!tokenValue) return;

  if (tokenPlacement === 'header' || !tokenPlacement) {
    if (!request.headers) request.headers = {};
    const prefix = tokenHeaderPrefix || 'Bearer';
    request.headers['Authorization'] = `${prefix} ${tokenValue}`.trim();
  } else {
    // Query parameter placement
    const key = tokenQueryKey || 'access_token';
    try {
      const url = new URL(request.url || '');
      url.searchParams.append(key, tokenValue);
      request.url = url.href;
    } catch {
      // If URL parsing fails, append manually
      const separator = request.url?.includes('?') ? '&' : '?';
      request.url = `${request.url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(tokenValue)}`;
    }
  }
};

export {
  BRUNO_OAUTH2_CALLBACK_URL,
  oauth2Store
};
