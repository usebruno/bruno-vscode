import axios from 'axios';
import https from 'https';
import http from 'http';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { monotonicNow } from './request-lifecycle';

// Match the shared resolver's download timeout, redirect limit and cache TTL.
// Bound retained entries; a rejected download is never cached.
const CACHE_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const MAX_CACHE_ENTRIES = 32;
type Entry = { expiresAt: number; script: Promise<string | undefined> };
const cache = new Map<string, Entry>();

export const getPacScript = (source: string, tlsOptions: https.AgentOptions): Promise<string | undefined> => {
  const ca = tlsOptions.ca;
  const trust = {
    ca: Array.isArray(ca) ? ca.map((value) => value.toString()) : ca?.toString(),
    rejectUnauthorized: tlsOptions.rejectUnauthorized !== false
  };
  // Include trust settings even for HTTP sources (redirects may reach HTTPS).
  // Hash the key so credentials in a PAC URL are not retained in cache keys.
  const key = createHash('sha256').update(JSON.stringify([source, trust])).digest('hex');
  const now = monotonicNow();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.script;
  }
  cache.delete(key);

  const entry: Entry = {
    expiresAt: now + CACHE_TTL_MS,
    script: (async (): Promise<string | undefined> => {
      let agent: https.Agent | undefined;
      try {
        if (source.startsWith('file://')) {
          return await readFile(fileURLToPath(source), 'utf8');
        }
        // An HTTP PAC source can redirect to HTTPS. Configure trust before
        // the first request so every HTTPS hop uses the same policy.
        agent = new https.Agent(trust);
        // Axios does not expose arbitrary TLS request options. Supply them at
        // the Node transport boundary, where they survive VS Code agent replacement.
        // Custom transports bypass Axios's redirect handler, so follow bounded
        // redirects explicitly with the same trust policy and download budget.
        const transport = {
          request: (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
            options.protocol === 'https:'
              ? https.request({ ...options, ...trust }, callback)
              : http.request(options, callback)
        };
        const deadline = monotonicNow() + DOWNLOAD_TIMEOUT_MS;
        // Bound DNS, connection establishment and response body as well as redirects.
        const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
        let url = new URL(source);
        for (let redirects = 0; ; redirects++) {
          if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return undefined;
          }
          const remaining = Math.ceil(deadline - monotonicNow());
          if (remaining <= 0) {
            return undefined;
          }
          const response = await axios.get<string>(url.href, {
            timeout: remaining, signal, proxy: false, responseType: 'text',
            maxRedirects: 0, httpsAgent: agent, transport,
            validateStatus: (status) => status >= 200 && status < 400
          });
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers?.location;
            if (redirects >= MAX_REDIRECTS || typeof location !== 'string' || !location) {
              return undefined;
            }
            const next = new URL(location, url);
            // Absolute same-origin redirects do not inherit URL userinfo.
            // Never carry credentials to a different origin, including a scheme/port change.
            if (next.origin === url.origin && !next.username && !next.password) {
              next.username = url.username;
              next.password = url.password;
            }
            url = next;
            continue;
          }

          return typeof response.data === 'string' ? response.data : undefined;
        }
      } catch {
        // Ordinary PAC download failure retains the desktop DIRECT fallback.
        return undefined;
      } finally {
        agent?.destroy();
      }
    })()
  };
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  void entry.script.then((script) => {
    if (script === undefined && cache.get(key) === entry) {
      cache.delete(key);
    }
  });

  return entry.script;
};
