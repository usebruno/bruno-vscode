import http from 'http';
import https from 'https';
import net from 'net';
import { join } from 'path';
import { Worker } from 'worker_threads';
import { createHash } from 'crypto';
import type { AxiosRequestConfig } from 'axios';
import type { ProxyConfigInput as ProxyConfig } from '@bruno-types/app/preferences';
import { getPacScript, invalidatePacScript } from './pac-script-cache';
import { discoverSystemProxy } from './system-proxy-discovery';
import { createRequestDeadline, monotonicNow, waitForProxyResolution, type RequestDeadline } from './request-lifecycle';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { enablePendingProxyCancellation } from './proxy-connection';
import { matchesSystemBypass } from './system-proxy-bypass';

export type { ProxyConfigInput as ProxyConfig } from '@bruno-types/app/preferences';

export interface SystemProxyConfig {
  http_proxy?: string | null;
  https_proxy?: string | null;
  no_proxy?: string | null;
  pac_url?: string | null;
  source?: string;
}

type SharedAgents = { httpAgent?: http.Agent; httpsAgent?: http.Agent };

// Use the public requests package API, with local structural types as in axios-instance.ts.
// The extension already resolves client certificates and custom CAs before selecting a route.
const { getHttpHttpsAgents } = require('@usebruno/requests') as {
  getHttpHttpsAgents: (args: {
    requestUrl: string;
    collectionPath: string;
    collectionLevelProxy: { inherit: boolean; config: ProxyConfig };
    options: {
      noproxy: boolean;
      shouldVerifyTls: boolean;
      shouldUseCustomCaCertificate: boolean;
      shouldKeepDefaultCaCertificates: boolean;
      cacheSslSession: boolean;
    };
  }) => Promise<SharedAgents>;
};

const SYSTEM_PROXY_TTL_MS = 30_000;
type SystemProxyEntry = {
  key: string;
  expiresAt: number;
  result: Promise<SystemProxyConfig>;
  snapshot?: SystemProxyConfig;
  bypassMasked: boolean;
  requiresOsBypass: boolean;
};
let discovery: SystemProxyEntry | undefined;
let lastSystem: (Pick<SystemProxyConfig, 'pac_url' | 'no_proxy'> & { bypassMasked: boolean }) | undefined;

const environmentProxy = (values: Array<string | undefined>, protocol: 'http' | 'https'): string | undefined => {
  const value = values.map((candidate) => candidate?.trim()).find(Boolean);
  if (!value) {
    return undefined;
  }

  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : protocol + '://' + value;
};

/**
 * UI callers await the complete shared snapshot. A request with a usable
 * environment endpoint need not wait for a cold OS lookup: use that explicit
 * configuration provisionally until discovery completes. Never override a
 * previously discovered PAC with this shortcut. Re-evaluate on the next hop.
 */
export const getSystemProxyConfig = (target?: URL): Promise<SystemProxyConfig> => {
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const key = createHash('sha256').update(JSON.stringify([
    http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY
  ])).digest('hex');
  const environment = {
    http_proxy: environmentProxy([http_proxy, HTTP_PROXY, all_proxy, ALL_PROXY], 'http'),
    https_proxy: environmentProxy([https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY], 'https'),
    no_proxy: no_proxy?.trim() || NO_PROXY?.trim()
  };
  if (!discovery || discovery.key !== key || discovery.expiresAt <= monotonicNow()) {
    const entry: SystemProxyEntry = {
      key, expiresAt: Infinity,
      bypassMasked: Boolean(environment.no_proxy),
      requiresOsBypass: !environment.no_proxy && Boolean(discovery?.bypassMasked || discovery?.requiresOsBypass || lastSystem?.bypassMasked),
      result: discoverSystemProxy().then((system) => {
        // The shared resolver merges the untrimmed environment before OS
        // settings. Correct that result without mutating process.env.
        const snapshot = {
          ...system,
          http_proxy: environment.http_proxy || (http_proxy || HTTP_PROXY || all_proxy || ALL_PROXY ? null : system.http_proxy),
          https_proxy: environment.https_proxy || (https_proxy || HTTPS_PROXY || all_proxy || ALL_PROXY ? null : system.https_proxy),
          no_proxy: environment.no_proxy || system.no_proxy?.trim()
        };
        entry.snapshot = snapshot;
        entry.expiresAt = monotonicNow() + SYSTEM_PROXY_TTL_MS;
        if (discovery === entry) {
          // Retain only OS-derived data, not a previous environment's bypass
          // list. Removing NO_PROXY must take effect on the very next request.
          lastSystem = {
            pac_url: system.pac_url,
            no_proxy: environment.no_proxy ? undefined : snapshot.no_proxy,
            bypassMasked: Boolean(environment.no_proxy)
          };
        }

        return snapshot;
      }, (error) => {
        if (discovery === entry) {
          discovery = undefined;
        }
        throw error;
      })
    };
    discovery = entry;
    // A request may take the provisional path; observe discovery rejection
    // even if nobody awaits the refresh.
    void entry.result.catch((): undefined => undefined);
  }
  const endpoint = target?.protocol === 'https:' ? environment.https_proxy : environment.http_proxy;
  // Invalid provisional values must not preempt a valid OS PAC. An expired
  // OS bypass may never grant DIRECT; refresh before using a matching rule.
  const validEndpoint = endpoint && isValidSystemEndpoint(endpoint);
  const needsOsBypass = target && !environment.no_proxy &&
    (discovery.requiresOsBypass || lastSystem?.bypassMasked || matchesSystemBypass(target, lastSystem?.no_proxy));
  if (target && validEndpoint && !discovery.snapshot && !lastSystem?.pac_url && !needsOsBypass) {
    return Promise.resolve({
      ...environment,
      no_proxy: environment.no_proxy,
      source: 'environment-pending'
    });
  }

  return discovery.result;
};

const normalizeBypass = (value?: string | string[]): string =>
  (Array.isArray(value) ? value.join(',') : value || '').trim().toLowerCase();

const normalizeConfig = (config: ProxyConfig): ProxyConfig => {
  const hostname = config.hostname?.trim();
  // A manual proxy must not silently become a direct connection. Reject URI
  // delimiters as well, since this field is a hostname, not a complete URL.
  if (!hostname || /[\s/@?#\\%]/.test(hostname) || (hostname.startsWith('[') && !hostname.endsWith(']'))) {
    throw new Error('Invalid proxy hostname');
  }
  const host = hostname.includes(':') && !hostname.startsWith('[') ? '[' + hostname + ']' : hostname;
  const parsed = new URL('http://' + host);
  if (parsed.port || parsed.username || parsed.password || !parsed.hostname || parsed.pathname !== '/') {
    throw new Error('Invalid proxy hostname');
  }
  // A blank port intentionally uses the proxy protocol's default, as in
  // Bruno Desktop (HTTP 80, HTTPS 443, SOCKS 1080). To retain the old VS Code
  // 8080 fallback, users must configure 8080 explicitly. Never invent a host.
  // Legacy collection settings may serialize the port as a decimal string.
  const rawPort = config.port;
  const port = rawPort == null || rawPort === '' ? null
    : typeof rawPort === 'number' ? rawPort
    : /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (port != null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Invalid proxy port');
  }

  const protocol = (config.protocol || 'http').toLowerCase();
  if (!['http', 'https', ...SocksProxyAgent.protocols].includes(protocol)) {
    throw new Error('Unsupported proxy protocol');
  }
  const auth = config.auth;

  return {
    ...config,
    protocol,
    hostname: parsed.hostname,
    port,
    auth: { ...auth, disabled: Boolean(auth?.disabled || !(auth?.username || auth?.password)) },
    bypassProxy: normalizeBypass(config.bypassProxy)
  };
};

// Validate the raw authority before WHATWG URL removes dot segments or normalizes backslashes.
const isProxyAuthority = (value: string): boolean => /^[^/?#\\\s]+\/?$/.test(value);

const fromSystemUrl = (value: string): ProxyConfig => {
  // getSystemProxy normalizes omitted schemes. Keep this boundary defensive for OS values.
  if (!isProxyAuthority(value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))) {
    throw new Error('Invalid proxy endpoint');
  }
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'http://' + value);
  if ((url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('Invalid proxy endpoint');
  }

  return {
    protocol: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: url.port ? Number(url.port) : null,
    auth: { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
  };
};

export const isValidSystemEndpoint = (endpoint: string): boolean => {
  try {
    normalizeConfig(fromSystemUrl(endpoint));

    return true;
  } catch {
    return false;
  }
};

/** HTTP agents expose a URL; SOCKS agents expose their parsed endpoint and DNS policy. */
const proxyFromAgent = (agent: http.Agent): URL | undefined => {
  const selected = agent as http.Agent & {
    proxy?: URL | { host: string; port: number; type: number; userId?: string; password?: string };
    shouldLookup?: boolean;
  };
  const proxy = selected.proxy;
  if (!proxy) {
    return undefined;
  }
  if (proxy instanceof URL) {
    return new URL(proxy.href);
  }

  const protocol = proxy.type === 4
    ? (selected.shouldLookup ? 'socks4' : 'socks4a')
    : (selected.shouldLookup ? 'socks5' : 'socks5h');
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? '[' + proxy.host + ']' : proxy.host;
  const url = new URL(protocol + '://' + host + ':' + proxy.port);
  if (proxy.userId || proxy.password) {
    url.username = encodeURIComponent(proxy.userId || '');
    url.password = encodeURIComponent(proxy.password || '');
  }

  return url;
};

// Bound evaluation even if the request itself has no timeout.
const PAC_EVALUATION_TIMEOUT_MS = 5000;

type PacWorkerResult =
  | { kind: 'directive'; directive: string | null }
  | { kind: 'initialization-failed' }
  | { kind: 'resolution-failed' };

/** PAC uses Bruno's public resolver, but runs in a request-owned worker. */
const resolvePacProxy = async (
  target: URL, pacSource: string, tlsOptions: https.AgentOptions,
  signal?: AxiosRequestConfig['signal'], deadline?: RequestDeadline
): Promise<URL | undefined> => {
  let worker: Worker | undefined;
  let budget: RequestDeadline | undefined;
  let evaluated = false;
  try {
    // Only the download is shared. A caller's timeout/cancellation must not
    // cancel a fetch still needed by other requests, or become a DIRECT route.
    let scriptEntry: ReturnType<typeof getPacScript> | undefined;
    const script = await waitForProxyResolution(() => {
      scriptEntry = getPacScript(pacSource, tlsOptions);

      return scriptEntry;
    }, signal, deadline);
    if (script === undefined) {
      return undefined;
    }
    const evaluationDeadline = createRequestDeadline(PAC_EVALUATION_TIMEOUT_MS)!;
    budget = deadline && deadline.expiresAt <= evaluationDeadline.expiresAt ? deadline : evaluationDeadline;
    const result = await waitForProxyResolution(() => new Promise<PacWorkerResult>((resolve) => {
      // Startup errors and early exits use the same fallback as evaluation errors.
      // Cancellation and deadline errors remain outside this fallback.
      try {
        worker = new Worker(join(__dirname, 'pac-worker.js'), {
          workerData: { script, requestUrl: target.href }
        });
      } catch {
        resolve({ kind: 'resolution-failed' });

        return;
      }
      worker.once('message', (message: PacWorkerResult) => {
        // A reported initialization failure is independent of caller cancellation
        // during cleanup; only the exact failed cache entry may be evicted.
        if (message.kind === 'initialization-failed' && scriptEntry) {
          invalidatePacScript(scriptEntry);
        }
        resolve(message);
      });
      worker.once('error', () => resolve({ kind: 'resolution-failed' }));
      worker.once('exit', () => resolve({ kind: 'resolution-failed' }));
    }), signal, budget);
    evaluated = true;
    const directive = result.kind === 'directive' ? result.directive : null;
    if (!directive) {
      return undefined;
    }
    // Match the shared factory's first-directive behavior and protocol mapping.
    const [keyword, endpoint] = directive.trim().split(/\s+/);
    const kind = keyword.toUpperCase();
    const protocol = kind === 'HTTPS' ? 'https'
      : kind === 'PROXY' || kind === 'HTTP' ? 'http'
      : kind === 'SOCKS4' ? 'socks4' : kind.startsWith('SOCKS') ? 'socks5' : undefined;
    if (!protocol || !endpoint || !isProxyAuthority(endpoint)) {
      return undefined;
    }
    try {
      const url = new URL(protocol + '://' + endpoint);
      // The agent decodes userinfo; malformed escapes must use the same
      // DIRECT fallback as other invalid PAC directives.
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      if (url.port === '0' || !url.hostname || (url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) {
        return undefined;
      }

      return url;
    } catch {
      return undefined;
    }
  } finally {
    // Never convert timeout/cancellation into a DIRECT route. Terminate even
    // when synchronous PAC evaluation is stuck.
    if (worker) {
      const termination = worker.terminate().catch((): undefined => undefined);
      if (evaluated) {
        // Observe termination even if cancellation wins this final wait.
        await waitForProxyResolution(() => termination, signal, budget);
      }
      // On a failed evaluation the original rejection must not wait for
      // native worker I/O. Termination has already been requested and observed.
    }
  }
};

/**
 * Reuse Bruno's manual bypass and proxy URI construction. The shared agent is
 * routing-only; our real agent keeps proxy TLS and destination TLS separate.
 * System bypass uses the Axios-compatible matcher; PAC returns a directive.
 */
export type ProxyRoute =
  | { kind: 'direct' }
  | { kind: 'proxy'; url: URL }
  | { kind: 'vscode-managed' };

export const resolveProxyRoute = async (
  target: URL, mode: 'off' | 'on' | 'system', config?: ProxyConfig,
  system?: SystemProxyConfig, tlsOptions: https.AgentOptions = {},
  signal?: AxiosRequestConfig['signal'], deadline?: RequestDeadline
): Promise<ProxyRoute> => {
  if (mode === 'off') {
    return { kind: 'direct' };
  }
  if (mode === 'system' && system?.pac_url) {
    const proxy = await resolvePacProxy(target, system.pac_url, tlsOptions, signal, deadline);

    // Preserve PAC DIRECT and the existing PAC failure fallback.
    return proxy ? { kind: 'proxy', url: proxy } : { kind: 'direct' };
  }
  if (mode === 'system' && matchesSystemBypass(target, system?.no_proxy)) {
    return { kind: 'direct' };
  }

  let agents: SharedAgents | undefined;
  try {
    const systemUrl = target.protocol === 'https:' ? system?.https_proxy : system?.http_proxy;
    const selected = mode === 'on' ? (config || {}) : systemUrl?.trim() ? fromSystemUrl(systemUrl.trim()) : undefined;
    const normalized = selected && normalizeConfig(selected);
    // No route for this scheme is not an explicit DIRECT decision. Retain
    // the extension host's proxy settings, including VS Code's http.proxy.
    if (!normalized) {
      return { kind: 'vscode-managed' };
    }

    // The shared factory handles manual bypass and SOCKS routing. Never pass
    // credentials into routing-only agent constructors (DEBUG can log URLs).
    agents = await getHttpHttpsAgents({
      requestUrl: target.href,
      collectionPath: '',
      collectionLevelProxy: { inherit: false, config: { ...normalized, auth: { disabled: true } } },
      options: {
        noproxy: false,
        shouldVerifyTls: false,
        shouldUseCustomCaCertificate: false,
        shouldKeepDefaultCaCertificates: true,
        cacheSslSession: false
      }
    });
    const agent = target.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent;
    const proxy = agent && proxyFromAgent(agent);
    const auth = normalized.auth;
    if (proxy && auth && !auth.disabled) {
      proxy.username = encodeURIComponent(auth.username || '');
      proxy.password = encodeURIComponent(auth.password || '');
    }

    return proxy ? { kind: 'proxy', url: proxy } : { kind: 'direct' };
  } catch {
    throw new Error('Invalid proxy configuration');
  } finally {
    agents?.httpAgent?.destroy();
    agents?.httpsAgent?.destroy();
  }
};

/** TLS settings for the proxy endpoint only, never the destination's client credentials. */
const proxyConnectionOptions = (proxy: URL, tlsOptions: https.AgentOptions) => {
  const host = proxy.hostname.replace(/^\[|\]$/g, '');

  return {
    keepAlive: true,
    ...(proxy.protocol === 'https:' && {
      ca: tlsOptions.ca,
      rejectUnauthorized: tlsOptions.rejectUnauthorized,
      // tls.connect does not infer SNI from host for HttpProxyAgent.
      ...(!net.isIP(host) && { servername: host })
    })
  };
};

/** Build an agent for the current destination (including redirect hops). */
export const createRequestAgent = (target: URL, proxy: URL | undefined, tlsOptions: https.AgentOptions): http.Agent => {
  const secure = target.protocol === 'https:';
  if (!proxy) {
    return secure ? new https.Agent({ keepAlive: true, ...tlsOptions }) : new http.Agent({ keepAlive: true });
  }

  // Trust settings for the proxy itself are separate from destination credentials.
  // Never send the destination's client certificate to an HTTPS proxy.
  const proxyOptions = proxyConnectionOptions(proxy, tlsOptions);
  // Both HTTP proxy agent constructors log their URL under DEBUG. Pass a
  // credential-free endpoint and supply proxy auth through their header hook.
  const endpoint = new URL(proxy.href);
  endpoint.username = '';
  endpoint.password = '';
  const agent = proxy.protocol.startsWith('socks')
    ? new SocksProxyAgent(proxy, { keepAlive: true })
    : secure ? new HttpsProxyAgent(endpoint, proxyOptions) : new HttpProxyAgent(endpoint, proxyOptions);
  if (!(agent instanceof SocksProxyAgent) && (proxy.username || proxy.password)) {
    const credential = Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64');
    agent.proxyHeaders = () => ({ 'Proxy-Authorization': 'Basic ' + credential });
  }

  // SOCKS uses URL.hostname verbatim for its TCP connection. IPv6 URL brackets
  // belong to the serialized URI, not the socket hostname.
  if (agent instanceof SocksProxyAgent && proxy.hostname.startsWith('[') && proxy.hostname.endsWith(']')) {
    agent.proxy.host = proxy.hostname.slice(1, -1);
  }

  enablePendingProxyCancellation(agent, endpoint, proxyOptions);

  // ClientRequest is constructed directly for explicit routing in the extension host.
  // agent-base otherwise infers the protocol from the https.request call stack.
  Object.assign(agent, { protocol: target.protocol, defaultPort: secure ? 443 : 80 });

  return agent;
};
