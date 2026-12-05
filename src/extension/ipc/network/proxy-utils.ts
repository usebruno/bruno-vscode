import http from 'http';
import https from 'https';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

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

export interface SystemProxyVariables {
  http_proxy?: string;
  https_proxy?: string;
  all_proxy?: string;
  no_proxy?: string;
}

export const buildProxyUrl = (config: ProxyConfig): string | undefined => {
  const hostname = config.hostname?.trim();
  if (!hostname) {
    return undefined;
  }
  const protocol = (config.protocol || 'http').toLowerCase();
  if (!['http', 'https', 'socks4', 'socks5'].includes(protocol)) {
    throw new Error('Unsupported proxy protocol');
  }
  const host = hostname.includes(':') && !hostname.startsWith('[') ? '[' + hostname + ']' : hostname;
  const port = config.port == null ? '' : ':' + config.port;
  const auth = config.auth;
  const credentials = auth && !auth.disabled && (auth.username || auth.password)
    ? encodeURIComponent(auth.username || '') + ':' + encodeURIComponent(auth.password || '') + '@'
    : '';

  return protocol + '://' + credentials + host + port;
};

export const shouldBypassProxy = (target: URL, entries?: string | string[]): boolean => {
  const patterns = (Array.isArray(entries) ? entries : [entries || '']).flatMap((entry) => entry.split(/[,;\s]+/));
  const hostname = target.hostname.toLowerCase();
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');

  return patterns.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) {
      return false;
    }
    if (pattern === '*') {
      return true;
    }
    const match = pattern.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (match && match[2] !== port) {
      return false;
    }
    const hostPattern = match ? match[1] : pattern;
    if (hostPattern.startsWith('.')) {
      return hostname === hostPattern.slice(1) || hostname.endsWith(hostPattern);
    }
    if (hostPattern.includes('*')) {
      const expression = hostPattern.split('*').map((part) => part.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&')).join('.*');
      return new RegExp('^' + expression + '$').test(hostname);
    }

    return hostname === hostPattern;
  });
};

export const resolveProxyUrl = (target: URL, mode: 'off' | 'on' | 'system', config?: ProxyConfig, env?: SystemProxyVariables): URL | undefined => {
  let value: string | undefined;
  if (mode === 'on' && config && !shouldBypassProxy(target, config.bypassProxy)) {
    value = buildProxyUrl(config);
  } else if (mode === 'system' && env && !shouldBypassProxy(target, env.no_proxy)) {
    value = (target.protocol === 'https:' ? env.https_proxy : env.http_proxy) || env.all_proxy;
  }
  if (!value?.trim()) {
    return undefined;
  }

  // Do not include the proxy URL in errors: it can contain credentials.
  try {
    const trimmed = value.trim();
    const proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'http://' + trimmed);
    if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(proxy.protocol) || !proxy.hostname) {
      throw new Error('Unsupported proxy');
    }

    return proxy;
  } catch {
    throw new Error('Invalid proxy configuration');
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

  // ClientRequest is constructed directly for explicit routing in the extension host.
  // agent-base otherwise infers the protocol from the https.request call stack.
  Object.assign(agent, { protocol: target.protocol, defaultPort: secure ? 443 : 80 });

  return agent;
};
