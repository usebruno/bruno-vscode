import axios, { AxiosError } from 'axios';
import https from 'https';
import dns from 'dns';
import type { LookupFunction } from 'net';
import http from 'http';
import { createHash } from 'crypto';
import { constants } from 'fs';
import { open } from 'fs/promises';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import { createRequestDeadline, monotonicNow, requestTimeoutError, waitForProxyResolution, withLocalReadSlot } from './request-lifecycle';

// Match the shared resolver's download timeout, redirect limit and cache TTL.
// Bound retained entries; a rejected download is never cached.
const CACHE_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const MAX_CACHE_ENTRIES = 32;
// Limit each decoded script before caching or transferring it to a worker.
export const MAX_PAC_SCRIPT_BYTES = 1024 * 1024;
type Entry = { expiresAt: number; script: Promise<string | undefined> };
const cache = new Map<string, Entry>();
const MAX_PENDING_HTTP_DOWNLOADS = 8;
const httpDownloads = new Map<string, Promise<string | undefined>>();

/** Evict only the cached promise that supplied a script which failed to initialize. */
export const invalidatePacScript = (script: Promise<string | undefined>): void => {
  for (const [key, entry] of cache) {
    if (entry.script === script && cache.get(key) === entry) {
      cache.delete(key);
      break;
    }
  }
};

export class PacLoaderBusyError extends Error {
  readonly code = 'EBUSY';

  constructor() {
    super('PAC loader is busy; retry the request');
    this.name = 'PacLoaderBusyError';
  }
}
const localReads = new Map<string, { result: Promise<string | undefined>; expiresAt: number }>();

const readLocalPac = async (source: string, signal: AbortSignal): Promise<string | undefined> => {
  // A FIFO can block during open, before a stream observes its abort signal.
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NONBLOCK);
  const handle = await open(fileURLToPath(source), flags);
  try {
    signal.throwIfAborted();
    const stat = await handle.stat();
    signal.throwIfAborted();
    if (!stat.isFile() || stat.size > MAX_PAC_SCRIPT_BYTES) {
      return undefined;
    }
    // One bounded buffer avoids retaining a large allocation for each short read.
    const buffer = Buffer.allocUnsafe(MAX_PAC_SCRIPT_BYTES + 1);
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, size, Math.min(64 * 1024, buffer.length - size), null);
      signal.throwIfAborted();
      if (!bytesRead) {
        break;
      }
      size += bytesRead;
      if (size > MAX_PAC_SCRIPT_BYTES) {
        return undefined;
      }
    }

    const script = buffer.toString('utf8', 0, size);

    return Buffer.byteLength(script, 'utf8') <= MAX_PAC_SCRIPT_BYTES ? script : undefined;
  } finally {
    await handle.close();
  }
};

// Saturation at any stage of PAC loading or evaluation is retryable.
export const { isPacResourceError, isPacTimeoutError } = require('./pac-resource-error.js') as {
  isPacResourceError: (error: unknown) => boolean;
  isPacTimeoutError: (error: unknown) => boolean;
};

const getLocalPac = (source: string): Promise<string | undefined> => {
  const key = fileURLToPath(source);
  const pending = localReads.get(key);
  if (pending) {
    return monotonicNow() >= pending.expiresAt ? Promise.reject(new PacLoaderBusyError()) : pending.result;
  }

  const controller = new AbortController();
  const deadline = createRequestDeadline(DOWNLOAD_TIMEOUT_MS)!;
  const operation = withLocalReadSlot(() => readLocalPac(source, controller.signal));
  const result = waitForProxyResolution(() => operation, undefined, deadline)
    .catch((error: unknown): undefined => {
      if (isPacResourceError(error)) {
        throw new PacLoaderBusyError();
      }
      if ((error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') {
        throw requestTimeoutError(DOWNLOAD_TIMEOUT_MS);
      }
      if (axios.isAxiosError(error) && error.code === AxiosError.ECONNABORTED) {
        throw error;
      }

      return undefined;
    })
    .finally(() => controller.abort());
  const reservation = { result, expiresAt: deadline.expiresAt };
  localReads.set(key, reservation);
  const release = () => {
    if (localReads.get(key) === reservation) {
      localReads.delete(key);
    }
  };
  // Keep ownership until the actual read and its handle cleanup settle,
  // regardless of the bounded result, cache eviction or caller cancellation.
  void operation.then(release, release);

  return result;
};

const readHttpPac = async (body: Readable): Promise<string | undefined> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_PAC_SCRIPT_BYTES) {
      return undefined;
    }
    chunks.push(bytes);
  }
  const script = Buffer.concat(chunks, size).toString('utf8');

  return Buffer.byteLength(script, 'utf8') <= MAX_PAC_SCRIPT_BYTES ? script : undefined;
};

export const getPacScript = (source: string, tlsOptions: https.AgentOptions): Promise<string | undefined> => {
  const ca = tlsOptions.ca;
  const trust = {
    ca: Array.isArray(ca) ? ca.map((value) => value.toString()) : ca?.toString(),
    // PAC controls routing independently of the API's TLS preference.
    // Never send destination client credentials or disable verification.
    rejectUnauthorized: true
  };
  // Include trust settings even for HTTP sources (redirects may reach HTTPS).
  // Hash the key so credentials in a PAC URL are not retained in cache keys.
  let identity: unknown = ['remote', source, trust];
  try {
    const url = new URL(source);
    if (url.protocol === 'file:') {
      // Local bytes do not depend on TLS policy. Use the same identity as the native read reservation.
      identity = ['file', fileURLToPath(url)];
    }
  } catch {
    // Invalid URLs retain the ordinary download-failure handling.
  }
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const now = monotonicNow();
  // A cached promise may still be pending when its native read's budget has
  // elapsed (before the deadline timer or eviction continuation runs).
  try {
    const url = new URL(source);
    if (url.protocol === 'file:') {
      const reservation = localReads.get(fileURLToPath(url));
      if (reservation && now >= reservation.expiresAt) {
        return Promise.reject(new PacLoaderBusyError());
      }
    }
  } catch {
    // Invalid file URLs use the existing download-failure handling below.
  }
  const activeDownload = httpDownloads.get(key);
  if (activeDownload) {
    return activeDownload;
  }
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.script;
  }
  cache.delete(key);

  let isHttp = false;
  try {
    isHttp = ['http:', 'https:'].includes(new URL(source).protocol);
  } catch {
    // Invalid URLs retain the ordinary fallback.
  }
  if (isHttp && httpDownloads.size >= MAX_PENDING_HTTP_DOWNLOADS) {
    return Promise.reject(new PacLoaderBusyError());
  }
  const controller = new AbortController();
  const deadline = createRequestDeadline(DOWNLOAD_TIMEOUT_MS)!;
  const signal = controller.signal;
  const operation = (async (): Promise<string | undefined> => {
    let agent: https.Agent | undefined;
    let verificationFailed = false;
    let lookupSettled: Promise<void> | undefined;
    try {
      let url = new URL(source);
      if (url.protocol === 'file:') {
        return await getLocalPac(url.href);
      }
      // An HTTP PAC source can redirect to HTTPS. Configure trust before
      // the first request so every HTTPS hop uses the same policy.
      agent = new https.Agent(trust);
      // Axios does not expose arbitrary TLS request options. Supply them at
      // the Node transport boundary, where they survive VS Code agent replacement.
      // Custom transports bypass Axios's redirect handler, so follow bounded
      // redirects explicitly with the same trust policy and download budget.
      let rawResponse: http.IncomingMessage | undefined;
      const discardRawResponse = async () => {
        const raw = rawResponse;
        rawResponse = undefined;
        if (!raw || raw.readableEnded || raw.closed) {
          return;
        }
        // A decoded stream can close before its underlying HTTP response.
        // Wait for the discarded raw message, not its potentially pooled socket.
        await new Promise<void>((resolve) => {
          raw.once('close', resolve);
          raw.destroy();
        });
      };
      const transport = {
        request: (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
          const capture = (response: http.IncomingMessage) => {
            rawResponse = response;
            callback(response);
          };

          // Aborting a socket does not cancel getaddrinfo. A redirect can
          // start its next lookup only after the preceding hop has resolved.
          const resolveHost: LookupFunction = options.lookup ?? dns.lookup;
          const lookup: LookupFunction = (host, settings, callback) => {
            let done!: () => void;
            lookupSettled = new Promise<void>((resolve) => { done = resolve; });
            try {
              resolveHost(host, settings, (...args) => {
                done();
                callback(...args);
              });
            } catch (error) {
              done();
              throw error;
            }
          };

          if (options.protocol !== 'https:') {
            return http.request({ ...options, lookup }, capture);
          }
          const request = https.request({ ...options, ...trust, lookup }, capture);
          request.once('error', () => {
            const socket = request.socket as import('tls').TLSSocket | null;
            verificationFailed = Boolean(socket?.authorizationError);
          });

          return request;
        }
      };
      for (let redirects = 0; ; redirects++) {
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          return undefined;
        }
        const remaining = Math.ceil(deadline.expiresAt - monotonicNow());
        if (remaining <= 0) {
          throw requestTimeoutError(DOWNLOAD_TIMEOUT_MS);
        }
        let response: import('axios').AxiosResponse<Readable>;
        try {
          response = await axios.get<Readable>(url.href, {
            timeout: remaining, signal, proxy: false, responseType: 'stream',
            maxRedirects: 0, httpsAgent: agent, transport,
            // Own every response stream, including non-success responses.
            validateStatus: () => true
          });
        } catch (error) {
          await discardRawResponse();
          throw error;
        }
        const abortBody = () => { response.data.destroy(); };
        // Observe a late response even if the caller's bounded wait expired.
        signal.addEventListener('abort', abortBody, { once: true });
        try {
          if (signal.aborted) {
            response.data.destroy();
            throw requestTimeoutError(DOWNLOAD_TIMEOUT_MS);
          }
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers?.location;
            if (redirects >= MAX_REDIRECTS || typeof location !== 'string' || !location) {
              return undefined;
            }
            const next = new URL(location, url);
            // Absolute same-origin redirects do not inherit URL userinfo.
            // Never carry credentials to a different origin.
            if (next.origin === url.origin && !next.username && !next.password) {
              next.username = url.username;
              next.password = url.password;
            }
            url = next;
            continue;
          }
          if (response.status < 200 || response.status >= 300) {
            return undefined;
          }

          return await readHttpPac(response.data);
        } finally {
          signal.removeEventListener('abort', abortBody);
          response.data.destroy();
          await discardRawResponse();
        }
      }
    } catch (error) {
      if (error instanceof PacLoaderBusyError) {
        throw error;
      }
      if (verificationFailed || /^(?:CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(?:GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE))/.test((error as NodeJS.ErrnoException)?.code ?? '')) {
        throw Object.assign(new Error('PAC certificate verification failed'), { code: 'ERR_PAC_CERTIFICATE' });
      }
      if (isPacResourceError(error)) {
        throw new PacLoaderBusyError();
      }
      if (signal.aborted || monotonicNow() >= deadline.expiresAt ||
          isPacTimeoutError(error)) {
        throw requestTimeoutError(DOWNLOAD_TIMEOUT_MS);
      }
      if ((error as NodeJS.ErrnoException)?.code === 'EAI_AGAIN') {
        throw Object.assign(new Error('Temporary PAC DNS failure, retry the request'), { code: 'EAI_AGAIN' });
      }

      // Ordinary PAC download failure retains the desktop DIRECT fallback.
      return undefined;
    } finally {
      agent?.destroy();
      if (lookupSettled) {
        await lookupSettled;
      }
    }
  })();
  // The HTTP reservation follows the underlying operation, not the evictable
  // cached result or a caller's deadline. Local reads have their own registry.
  const script = isHttp ? waitForProxyResolution(() => operation, undefined, deadline).finally(() => controller.abort()) : operation;
  if (isHttp) {
    httpDownloads.set(key, script);
    const release = () => {
      if (httpDownloads.get(key) === script) {
        httpDownloads.delete(key);
      }
    };
    void operation.then(release, release);
  }
  const entry: Entry = { expiresAt: now + CACHE_TTL_MS, script };
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  const evict = () => {
    if (cache.get(key) === entry) {
      cache.delete(key);
    }
  };
  void entry.script.then((script) => {
    if (script === undefined) {
      evict();
    }
  }, evict);

  return entry.script;
};
