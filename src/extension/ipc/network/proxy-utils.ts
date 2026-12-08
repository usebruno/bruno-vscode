import http from 'http';
import https from 'https';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { pendingConnectionSignals } from './request-lifecycle';

export interface ProxyConfig {
  protocol?: string;
  hostname?: string;
  port?: number | null;
  auth?: {
    username?: string;
    password?: string;
    disabled?: boolean;
  };
  bypassProxy?: string | string[];
}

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
const { getSystemProxy, getHttpHttpsAgents, resolveAgentsFromPac } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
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
  resolveAgentsFromPac: (args: {
    pacSource: string;
    requestUrl: string;
    requestProtocol: 'http' | 'https';
    tlsOptions: https.AgentOptions;
    disableCache: boolean;
    hostname: string;
  }) => Promise<SharedAgents>;
};

/** Resolve OS settings and environment variables together, including ALL_PROXY fallback. */
export const getSystemProxyConfig = (): Promise<SystemProxyConfig> => getSystemProxy();

const normalizeBypass = (value?: string | string[]): string =>
  (Array.isArray(value) ? value.join(',') : value || '').trim().toLowerCase();

const normalizeConfig = (config: ProxyConfig): ProxyConfig | undefined => {
  const hostname = config.hostname?.trim();
  if (!hostname) return undefined;

  const protocol = (config.protocol || 'http').toLowerCase();
  if (!['http', 'https', ...SocksProxyAgent.protocols].includes(protocol)) {
    throw new Error('Unsupported proxy protocol');
  }
  const auth = config.auth;
  return {
    ...config,
    protocol,
    hostname: hostname.includes(':') && !hostname.startsWith('[') ? '[' + hostname + ']' : hostname,
    auth: { ...auth, disabled: Boolean(auth?.disabled || !(auth?.username || auth?.password)) },
    bypassProxy: normalizeBypass(config.bypassProxy)
  };
};

const fromSystemUrl = (value: string, bypass?: string | null): ProxyConfig => {
  // getSystemProxy normalizes omitted schemes. Keep this boundary defensive for OS values.
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'http://' + value);
  return {
    protocol: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: url.port ? Number(url.port) : null,
    auth: { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
    bypassProxy: bypass || ''
  };
};

/** HTTP agents expose a URL; SOCKS agents expose their parsed endpoint and DNS policy. */
const proxyFromAgent = (agent: http.Agent): URL | undefined => {
  const selected = agent as http.Agent & {
    proxy?: URL | { host: string; port: number; type: number; userId?: string; password?: string };
    shouldLookup?: boolean;
  };
  const proxy = selected.proxy;
  if (!proxy) return undefined;
  if (proxy instanceof URL) return new URL(proxy.href);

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

/**
 * Reuse Bruno's bypass, proxy URI construction and PAC selection. The returned agents are
 * routing-only: no request is sent through them. The extension transport constructs its own
 * connection agent so the existing request-level CA policy and destination mTLS credentials
 * cannot be replaced by the shared factory's TLS defaults or forwarded to an HTTPS proxy.
 */
export const resolveProxyUrl = async (
  target: URL, mode: 'off' | 'on' | 'system', config?: ProxyConfig,
  system?: SystemProxyConfig, tlsOptions: https.AgentOptions = {}
): Promise<URL | undefined> => {
  if (mode === 'off') return undefined;

  let agents: SharedAgents | undefined;
  try {
    if (mode === 'system' && system?.pac_url) {
      // Use the shared PAC implementation and the extension's CA/verification policy.
      // As in Bruno Desktop, the shared resolver selects the first directive.
      try {
        agents = await resolveAgentsFromPac({
          pacSource: system.pac_url,
          requestUrl: target.href,
          requestProtocol: target.protocol === 'https:' ? 'https' : 'http',
          tlsOptions: { ca: tlsOptions.ca, rejectUnauthorized: tlsOptions.rejectUnauthorized !== false },
          disableCache: true,
          hostname: target.hostname
        });
      } catch {
        // Match Bruno Desktop: a failed OS PAC lookup falls back to a direct connection.
        // Do not apply this fallback to explicit or non-PAC system proxy configuration.
        return undefined;
      }
    } else {
      const systemUrl = target.protocol === 'https:' ? system?.https_proxy : system?.http_proxy;
      const selected = mode === 'on' ? config : systemUrl?.trim() ? fromSystemUrl(systemUrl.trim(), system?.no_proxy) : undefined;
      const normalized = selected && normalizeConfig(selected);
      if (!normalized) return undefined;

      // Use the collection-specific branch even for a resolved OS URL: it also supports SOCKS.
      // TLS is deliberately not initialized for these temporary agents, which never connect.
      agents = await getHttpHttpsAgents({
        requestUrl: target.href,
        collectionPath: '',
        collectionLevelProxy: { inherit: false, config: normalized },
        options: {
          noproxy: false,
          shouldVerifyTls: false,
          shouldUseCustomCaCertificate: false,
          shouldKeepDefaultCaCertificates: true,
          cacheSslSession: false
        }
      });
    }

    const agent = target.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent;
    return agent && proxyFromAgent(agent);
  } catch {
    // Shared errors may contain proxy credentials; don't include them in request logs.
    throw new Error('Invalid proxy configuration');
  } finally {
    // The shared factory is called with caching disabled; these agents are never used for I/O.
    agents?.httpAgent?.destroy();
    agents?.httpsAgent?.destroy();
  }
};

/** Build an agent for the current destination (including redirect hops). */
export const createRequestAgent = (target: URL, proxy: URL | undefined, tlsOptions: https.AgentOptions): http.Agent => {
  const secure = target.protocol === 'https:';
  if (!proxy) {
    return secure ? new https.Agent({ keepAlive: true, ...tlsOptions }) : new http.Agent({ keepAlive: true });
  }

  // Trust settings for the proxy itself are separate from destination credentials.
  // Never send the destination's client certificate to an HTTPS proxy.
  const proxyOptions = { keepAlive: true, ...(proxy.protocol === 'https:' && { ca: tlsOptions.ca, rejectUnauthorized: tlsOptions.rejectUnauthorized }) };
  const agent = proxy.protocol.startsWith('socks')
    ? new SocksProxyAgent(proxy, { keepAlive: true })
    : secure ? new HttpsProxyAgent(proxy, proxyOptions) : new HttpProxyAgent(proxy, proxyOptions);

  if (agent instanceof HttpsProxyAgent) {
    const connect = agent.connect.bind(agent);
    agent.connect = async (request, options) => {
      const signal = pendingConnectionSignals.get(request);
      if (!signal) return connect(request, options);
      if (signal.aborted) throw signal.reason;

      // HttpsProxyAgent passes constructor options to net.connect/tls.connect.
      // A per-attempt delegate avoids mutating a pooled agent's connect options,
      // and aborting the signal destroys the actual pending CONNECT socket.
      const connectOptions = { ...proxyOptions, signal };
      const attempt = new HttpsProxyAgent(proxy, connectOptions);
      attempt.on('proxyConnect', (response, req) => agent.emit('proxyConnect', response, req));
      try {
        const socket = await attempt.connect(request, options);
        if (signal.aborted) {
          socket.destroy();
          throw signal.reason;
        }
        return socket;
      } catch (error) {
        throw signal.aborted ? signal.reason : error;
      }
    };
  }

  // SOCKS uses URL.hostname verbatim for its TCP connection. IPv6 URL brackets
  // belong to the serialized URI, not the socket hostname.
  if (agent instanceof SocksProxyAgent && proxy.hostname.startsWith('[') && proxy.hostname.endsWith(']')) {
    agent.proxy.host = proxy.hostname.slice(1, -1);
  }

  // ClientRequest is constructed directly for explicit routing in the extension host.
  // agent-base otherwise infers the protocol from the https.request call stack.
  Object.assign(agent, { protocol: target.protocol, defaultPort: secure ? 443 : 80 });

  return agent;
};
