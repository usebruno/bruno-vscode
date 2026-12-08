import http from 'http';
import https from 'https';
import net from 'net';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { enablePendingProxyCancellation } from './proxy-connection';

export interface ProxyConfig {
  protocol?: string;
  hostname?: string;
  port?: number | string | null;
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
  // The collection editor serializes an empty port as ''. Legacy settings may
  // also contain a decimal string. Preserve omission rather than inventing a port.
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

// Axios's system proxy path also supports CIDR exclusions. The shared Bruno
// matcher handles host/suffix/port rules but does not handle CIDR networks.
// Do not resolve DNS here: only IP literals can match a CIDR exclusion.
const normalizeCidrAddress = (value: string): { address: string; family: number; mapped: boolean } | undefined => {
  let raw = value.replace(/^\[|\]$/g, '');
  // Match the older Axios path's shorthand and octal/hex IPv4 notation.
  // Reject a single numeric component and a trailing dot in a CIDR base.
  if (!raw.includes(':') && !net.isIP(raw) && /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,3}$/i.test(raw)) {
    try { raw = new URL('http://' + raw).hostname; } catch { return undefined; }
  }
  const family = net.isIP(raw);
  if (family === 4) return { address: raw, family, mapped: false };
  if (family !== 6) return undefined;
  // Scoped IPv6 addresses are not supported by the WHATWG URL parser.
  if (raw.includes('%')) return undefined;
  const address = new URL('http://[' + raw + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return { address: [high >> 8, high & 255, low >> 8, low & 255].join('.'), family: 4, mapped: true };
  }
  return { address, family, mapped: false };
};

const matchesSystemCidr = (target: URL, bypass?: string | null): boolean => {
  const address = normalizeCidrAddress(target.hostname);
  if (!address) return false;
  return (bypass || '').split(/[,;\s]+/).some(entry => {
    const match = /^([^/]+)\/(0|[1-9]\d{0,2})$/.exec(entry);
    if (!match) return false;
    // Brackets, when present, must enclose an IPv6 address.
    const base = match[1];
    if ((base.includes('[') || base.includes(']')) && !/^\[[^\[\]]*:[^\[\]]*\]$/.test(base)) return false;
    const network = normalizeCidrAddress(base);
    if (!network || network.family !== address.family) return false;
    const prefix = Number(match[2]) - (network.mapped ? 96 : 0);
    if (prefix < 0 || prefix > (network.family === 4 ? 32 : 128)) return false;
    const family = network.family === 4 ? 'ipv4' : 'ipv6';
    const subnet = new net.BlockList();
    subnet.addSubnet(network.address, prefix, family);
    return subnet.check(address.address, family);
  });
};

// Axios additionally treats loopback spellings as equivalent and normalizes
// IPv4-mapped IPv6 in exact host exclusions. Keep these system-only rules;
// ordinary domain, wildcard and port matching stays with the shared package.
const matchesSystemLocalHost = (target: URL, bypass?: string | null): boolean => {
  const host = target.hostname.toLowerCase().replace(/\.+$/, '');
  const ip = normalizeCidrAddress(host);
  const isLocal = (hostname: string, address: ReturnType<typeof normalizeCidrAddress>) =>
    hostname === 'localhost' || Boolean(address && (
      address.family === 4 ? address.address === '0.0.0.0' || address.address.startsWith('127.')
        : address.address === '::' || address.address === '::1'
    ));
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  return (bypass || '').toLowerCase().split(/[,;\s]+/).some(entry => {
    if (!entry || entry.includes('/') || entry.includes('*')) return false;
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry);
    if (match?.[2] && Number(match[2]) !== port) return false;
    const hostname = (match ? match[1] : entry).replace(/\.+$/, '');
    const address = normalizeCidrAddress(hostname);
    return Boolean(ip && address && ip.family === address.family && ip.address === address.address)
      || (isLocal(host, ip) && isLocal(hostname, address));
  });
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
  let auth: ProxyConfig['auth'];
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
      if (mode === 'system' && (matchesSystemCidr(target, system?.no_proxy) || matchesSystemLocalHost(target, system?.no_proxy))) {
        return undefined;
      }
      const systemUrl = target.protocol === 'https:' ? system?.https_proxy : system?.http_proxy;
      const selected = mode === 'on' ? (config || {}) : systemUrl?.trim() ? fromSystemUrl(systemUrl.trim(), system?.no_proxy) : undefined;
      const normalized = selected && normalizeConfig(selected);
      if (!normalized) return undefined;

      auth = normalized.auth;
      // Routing-only agents must never receive credentials: their constructors
      // may print the proxy URL when DEBUG is enabled.
      // Use the collection-specific branch even for a resolved OS URL: it also supports SOCKS.
      // TLS is deliberately not initialized for these temporary agents, which never connect.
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
    }

    const agent = target.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent;
    const proxy = agent && proxyFromAgent(agent);
    if (proxy && auth && !auth.disabled) {
      proxy.username = encodeURIComponent(auth.username || '');
      proxy.password = encodeURIComponent(auth.password || '');
    }
    return proxy;
  } catch {
    // Shared errors may contain proxy credentials; don't include them in request logs.
    throw new Error('Invalid proxy configuration');
  } finally {
    // The shared factory is called with caching disabled; these agents are never used for I/O.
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
