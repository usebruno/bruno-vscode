/**
 * Axios instance configuration
 * Creates and configures axios instances for HTTP requests
 */

import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse, AxiosError, InternalAxiosRequestConfig } from 'axios';
import { NtlmClient, type NtlmCredentials } from 'axios-ntlm';
import FormData from 'form-data';
import http from 'http';
import https from 'https';
import { Readable } from 'stream';
import { URL } from 'url';
import { isSameOrigin } from '@usebruno/common/utils';
import type { NetworkLogEntry } from '@bruno-types';
import { getCookieStringForUrl, saveCookies } from '../../utils/cookies';
import { preferencesUtil } from '../../store/preferences';
import { safeStringifyJSON } from '../../utils/common';
import { MultipartField, createFormData, formatMultipartData, measureMultipartFiles, releaseFormData } from '../../utils/form-data';
import { createConnectionLoggingTransport, sslValidationMessage, type ConnectionLogOptions } from './connection-log';
import { createRequestDeadline, getResponseCompletionFailure, getRequestDeadlineFailure, monotonicNow, MAX_TIMER_DELAY_MS, readResponseBody, remainingRequestTime, requestTimeoutError, scheduleRequestDeadline, trackAdapterResponseBody, finishResponseUpload, waitForProxyResolution, waitForRequestRead, type RequestDeadline } from './request-lifecycle';
import type { CACertificatesCount, CertsAndProxyConfigResult } from './cert-utils';
import { createRequestAgent, getSystemProxyConfig, resolveProxyRoute, type ProxyRoute, type ProxyConfig } from './proxy-utils';

type DigestClient = ((config: InternalAxiosRequestConfig) => Promise<AxiosResponse>) & {
  interceptors: { response: Pick<AxiosInstance['interceptors']['response'], 'use'> };
};

// Import digest auth helper using require due to type declaration issues in @usebruno/requests
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { addDigestInterceptor, handleNtlmRedirect } = require('@usebruno/requests') as {
  addDigestInterceptor: (axiosInstance: DigestClient, request: { digestConfig: { username?: string; password?: string } }) => void;
  handleNtlmRedirect: (requestConfig: AxiosRequestConfig, fromUrl: string, redirectUrl: string, forwardAuthorizationHeader: boolean) => void;
};

const redirectResponseCodes = [301, 302, 303, 307, 308];

// WHATWG URL removes a written default port, but KDE exception rules
// distinguish an omitted port from :80 or :443. Look only at the authority.
const writtenAuthority = (value: string, baseProtocol?: string): string | undefined => {
  // Match URL preprocessing. Non-ASCII whitespace belongs to the path,
  // even if it is immediately followed by two slashes.
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) {
    start++;
  }
  while (end > start && value.charCodeAt(end - 1) <= 0x20) {
    end--;
  }
  const input = value.slice(start, end).replace(/[\r\n\t]/g, '');

  // Special URLs with a new scheme can introduce an authority even
  // without two slashes. A same-scheme reference like https:next cannot.
  const [, scheme, slashes, authority] = /^(https?:)?([\\/]*)([^\\/?#]*)/i.exec(input)!;

  return slashes.length >= 2 || (scheme && scheme.toLowerCase() !== baseProtocol) ? authority : undefined;
};

const hasPort = (authority?: string): boolean => !!authority && /:\d+$/.test(authority);

const resolveRelativeRedirect = (location: string, base?: string): string => {
  const resolved = new URL(location, base);
  if (resolved.port || !['http:', 'https:'].includes(resolved.protocol)) {
    return resolved.href;
  }
  // A network-path reference (//host/path) supplies its own authority,
  // even if its normalized origin happens to match the original one.
  const original = base ? new URL(base) : undefined;
  const authority = writtenAuthority(location, original?.protocol) ??
    (base && original?.origin === resolved.origin ? writtenAuthority(base) : undefined);
  if (!hasPort(authority)) {
    return resolved.href;
  }
  const path = resolved.href.indexOf('/', resolved.protocol.length + 2);
  const port = resolved.protocol === 'https:' ? ':443' : ':80';

  return resolved.href.slice(0, path) + port + resolved.href.slice(path);
};

/** Set per hop, so a redirect chain times each request. */
type TimedRequestConfig = InternalAxiosRequestConfig & { metadata?: { startTime: number; requestedTimeout?: number; redirectCount?: number }; initialDeadline?: RequestDeadline };

const getHttpVersion = (response: AxiosResponse): string | undefined =>
  (response.request as { res?: { httpVersion?: string } } | undefined)?.res?.httpVersion;

const getElapsedMs = (config?: AxiosRequestConfig): number => {
  const startTime = (config as TimedRequestConfig | undefined)?.metadata?.startTime;
  return startTime ? Date.now() - startTime : 0;
};

/** Error properties are non-enumerable, so JSON.stringify renders an Error as `{}`. */
const describeError = (value: unknown): string | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(describeError).filter(Boolean).join('\n') || undefined;
  }
  return value instanceof Error ? value.message : safeStringifyJSON(value);
};

const stringifyRequestBody = (config: AxiosRequestConfig): string | undefined => {
  const data = config.data;
  if (data === undefined || data === null || data === '') {
    return undefined;
  }
  if (typeof data === 'string') {
    return data;
  }
  // A buffer body is a file upload; keep the file itself out of the log.
  if (Buffer.isBuffer(data)) {
    return '<request body redacted>';
  }
  if (data instanceof FormData) {
    // Not parseDataFromRequest: it deep-clones what it is given, file buffers included.
    const fields = (config as { _originalMultipartData?: MultipartField[] })._originalMultipartData;
    return fields?.length ? formatMultipartData(fields, (data as { _boundary?: string })._boundary || 'boundary') : undefined;
  }
  if (typeof (data as { pipe?: unknown }).pipe === 'function') {
    return undefined;
  }
  return safeStringifyJSON(data, 2);
};

interface AxiosInstanceOptions {
  timeout?: number;
  maxBodyLength?: number;
  maxContentLength?: number;
  httpsAgentOptions?: https.AgentOptions;
  proxyMode?: 'off' | 'on' | 'system';
  proxyConfig?: ProxyConfig;
  onSystemRoute?: (route: ProxyRoute) => void;
  requestMaxRedirects?: number;
  digestConfig?: {
    username?: string;
    password?: string;
  };
  ntlmConfig?: {
    username: string;
    password: string;
    domain?: string;
  };
  collectionPath?: string;
  disableCookies?: boolean;
  timeline?: NetworkLogEntry[];
}

type ManagedAxiosInstance = AxiosInstance & { dispose: () => void };

// Ask the native adapter for its decoded stream so the same deadline
// covers both the wire response and decompression. Restore the caller's
// config and Axios's buffered data format, including HTTP error bodies.
const dispatchBuffered = async (
  config: InternalAxiosRequestConfig, adapter: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>, maxRedirects: number
): Promise<AxiosResponse> => {
  let response: AxiosResponse;
  let failure: AxiosError | undefined;
  try {
    response = await adapter({
      ...config, responseType: 'stream',
      maxContentLength: config.maxContentLength === Infinity ? -1 : config.maxContentLength
    });
  } catch (error) {
    if (!axios.isAxiosError(error)) {
      throw error;
    }
    error.config = config;
    if (!error.response) {
      throw error;
    }
    failure = error;
    response = error.response;
  }
  response.config = config;
  const redirectCount = (config as TimedRequestConfig).metadata?.redirectCount ?? 0;
  // The redirect interceptor owns a followed hop, including discarding its
  // body and cancelling an incomplete upload. Only buffer terminal responses.
  if (failure && redirectResponseCodes.includes(response.status) &&
      redirectCount < maxRedirects && response.headers['location']) {
    if (response.data instanceof Readable) {
      response.data.on('error', () => {});
    }
    throw failure;
  }
  try {
    const data = await readResponseBody(response.data, response.request, config.signal);
    if (config.responseType === 'arraybuffer') {
      response.data = data;
    } else {
      const encoding = config.responseEncoding as BufferEncoding | undefined;
      const text = data.toString(encoding);
      response.data = !encoding || encoding === 'utf8' ? text.replace(/^\uFEFF/, '') : text;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // Preserve terminal HTTP metadata, never an incomplete or undecoded body.
    const terminal = !axios.isCancel(error) && !config.signal?.aborted &&
      code !== AxiosError.ECONNABORTED && code !== AxiosError.ETIMEDOUT && code !== AxiosError.ERR_CANCELED;
    const metadata = terminal && !redirectResponseCodes.includes(response.status) ? { ...response, data: undefined as unknown } : undefined;
    throw AxiosError.from(error, code, config, response.request, metadata);
  }
  if (failure) {
    throw failure;
  }

  return response;
};

const createAxiosInstance = (options: AxiosInstanceOptions = {}): ManagedAxiosInstance => {
  const {
    timeout = 0,
    maxBodyLength = Infinity,
    maxContentLength = Infinity,
    httpsAgentOptions = {},
    proxyMode = 'off',
    proxyConfig,
    requestMaxRedirects = 5,
    digestConfig,
    ntlmConfig,
    collectionPath,
    disableCookies,
    timeline
  } = options;

  const { ca, cert, key, pfx, passphrase, rejectUnauthorized, caCertificatesCount } = httpsAgentOptions as Record<string, unknown>;

  // VS Code's @vscode/proxy-agent replaces the agent under http.proxySupport=override (the default),
  // dropping agent-level TLS options. Request-level options survive, so the transport sets these on each request.
  const tlsOptions: https.AgentOptions = {
    rejectUnauthorized: rejectUnauthorized !== false,
    ...(ca !== undefined && { ca: ca as string | string[] }),
    ...(cert !== undefined && { cert: cert as string | Buffer }),
    ...(key !== undefined && { key: key as string | Buffer }),
    ...(pfx !== undefined && { pfx: pfx as string | Buffer }),
    ...(passphrase !== undefined && { passphrase: passphrase as string }),
  };

  const log = (type: NetworkLogEntry['type'], message?: string): void => {
    timeline?.push({ timestamp: new Date(), type, message });
  };

  const proxyModeMessage = `Proxy mode: ${proxyMode}`;

  // Axios clones plain transport objects during config merge. Track the function instead
  // so redirects and auth retries refresh our per-hop transport without replacing custom ones.
  const managedTransports = new WeakMap<object, ConnectionLogOptions>();
  const ntlmAdapters = new WeakSet<object>();
  const ntlmRequests = new WeakMap<object, http.ClientRequest>();
  const dispatchWithDeadline = (config: InternalAxiosRequestConfig, adapter: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>): Promise<AxiosResponse> => {
    const transportOptions = managedTransports.get(config.transport?.request);
    const budget = transportOptions?.deadline;
    if (!transportOptions || !budget) {
      return adapter(config);
    }
    let cancel: (() => void) | undefined;
    const customAdapter = adapter !== axios.getAdapter('http');
    const callerSignal = config.signal;
    const controller = customAdapter ? new AbortController() : undefined;
    // Axios checks the original config's signal after adapter settlement.
    // Keep timeout cancellation private so it cannot mask the timeout error.
    const adapterConfig = controller ? { ...config, signal: controller.signal } : config;
    let retainCallerSignal = false;
    let onCallerAbort: (() => void) | undefined;
    const removeCallerListener = () => {
      if (onCallerAbort) {
        callerSignal?.removeEventListener?.('abort', onCallerAbort);
      }
    };
    const restoreCallerSignal = (resultConfig?: InternalAxiosRequestConfig) => {
      if (controller && resultConfig?.signal === controller.signal) {
        resultConfig.signal = callerSignal;
      }
    };
    const trackBody = (response?: AxiosResponse) => {
      if (customAdapter && response?.data instanceof Readable) {
        const body = response.data;
        if (controller && !body.closed && !body.readableEnded) {
          retainCallerSignal = true;
        }
        trackAdapterResponseBody(body, response.request, budget, (error) => controller?.abort(error), removeCallerListener);
      }
    };

    return new Promise<AxiosResponse>((resolve, reject) => {
      transportOptions.onPendingTimeout = reject;
      // Native Axios can await metadata before constructing a ClientRequest.
      // Hand the deadline to the transport only once its timer is armed.
      remainingRequestTime(budget);
      let expired = false;
      const expire = () => {
        expired = true;
        const error = requestTimeoutError(budget.timeout, budget.policy);
        reject(error);
        controller?.abort(error);
      };
      if (controller) {
        onCallerAbort = () => {
          // An adapter may ignore its signal. Settle the caller independently
          // and dispose any stream the adapter delivers after cancellation.
          reject(new axios.CanceledError(undefined, config));
          controller.abort();
        };
        callerSignal?.addEventListener?.('abort', onCallerAbort, { once: true });
        if (callerSignal?.aborted) {
          onCallerAbort();

          return;
        }
      }
      cancel = scheduleRequestDeadline(budget, expire);
      if (expired || monotonicNow() >= budget.expiresAt) {
        if (!expired) {
          expire();
        }

        return;
      }
      if (!customAdapter) {
        transportOptions.onDispatch = cancel;
      }
      const rejectLateCustomResponse = (response?: AxiosResponse): boolean => {
        if (!customAdapter || (!controller?.signal.aborted && monotonicNow() < budget.expiresAt)) {
          return false;
        }
        if (response?.data instanceof Readable) {
          response.data.destroy();
        }
        const request = response?.request;
        if (request instanceof http.ClientRequest && !request.destroyed && !request.writableFinished) {
          request.destroy();
        }
        if (!controller?.signal.aborted) {
          expire();
        }

        return true;
      };
      const buffered = !customAdapter && config.responseType !== 'stream' && !/^data:/i.test(config.url?.trim() ?? '');
      const dispatched = buffered ? dispatchBuffered(config, adapter, requestMaxRedirects) : adapter(adapterConfig);
      void dispatched.then((response) => {
        restoreCallerSignal(response.config);
        if (!rejectLateCustomResponse(response)) {
          const late = !customAdapter && !(response.data instanceof Readable) ? getResponseCompletionFailure(response.request) : undefined;
          if (late) {
            reject(late);
          } else {
            trackBody(response);
            resolve(response);
          }
        }
      }, (error) => {
        const response = (error as AxiosError)?.response;
        restoreCallerSignal((error as AxiosError)?.config);
        restoreCallerSignal(response?.config);
        if (!rejectLateCustomResponse(response)) {
          const late = !customAdapter && response && !(response.data instanceof Readable)
            ? getResponseCompletionFailure(response.request) : undefined;
          trackBody(response);
          reject(late ?? error);
        }
      }).catch(reject);
    }).finally(() => {
      cancel?.();
      if (!retainCallerSignal) {
        removeCallerListener();
      }
      delete transportOptions.onDispatch;
      delete transportOptions.onPendingTimeout;
    });
  };
  const makeTransport = (transportOptions: ConnectionLogOptions) => {
    const transport = createConnectionLoggingTransport(transportOptions);
    if (ntlmConfig) {
      const send = transport.request;
      transport.request = (...args: Parameters<typeof send>) => {
        const request = send(...args);
        ntlmRequests.set(transport.request, request);

        return request;
      };
    }
    managedTransports.set(transport.request, transportOptions);

    return transport;
  };
  const defaultTransport = makeTransport({
    log,
    timeout,
    caCertificatesCount: caCertificatesCount as Partial<CACertificatesCount> | undefined,
    proxyModeMessage,
    tlsOptions
  });

  const defaultHttpsAgent = new https.Agent({ keepAlive: true, ...tlsOptions });
  // NTLM requires connection reuse even when the extension host owns routing.
  const ntlmHttpAgent = ntlmConfig ? new http.Agent({ keepAlive: true }) : undefined;
  const config: AxiosRequestConfig = {
    timeout,
    maxBodyLength,
    maxContentLength,
    maxRedirects: 0,
    responseType: 'stream',
    proxy: false,
    httpsAgent: defaultHttpsAgent,
    // Keep the default transport available and refresh its deadline for each actual request.
    transport: defaultTransport,
    headers: {
      'User-Agent': 'bruno-runtime/1.0',
      // VS Code's proxy agent drops the agent above, and Node's global agent sends `Connection: close`.
      Connection: 'keep-alive'
    }
  };

  const instance = axios.create(config);
  const agents = new Map<string, ReturnType<typeof createRequestAgent>>();
  const multipartForms = new Set<FormData>();

  const logResponseHeaders = (headers: Record<string, unknown>, elapsedMs: number): void => {
    Object.entries(headers || {}).forEach(([name, value]) => {
      log('responseHeader', `${name}: ${value}`);
    });
    log('responseHeader', `request-duration: ${elapsedMs}`);
  };

  const shouldSendCookies = () => !disableCookies && preferencesUtil.shouldSendCookies();
  const shouldStoreCookies = () => !disableCookies && preferencesUtil.shouldStoreCookies();

  instance.interceptors.request.use(async (requestConfig: InternalAxiosRequestConfig) => {
    if (requestConfig.data instanceof FormData) {
      multipartForms.add(requestConfig.data);
    }
    const startTime = Date.now();
    const timeoutPolicy = { timeoutErrorMessage: requestConfig.timeoutErrorMessage, transitional: requestConfig.transitional };
    const timed = requestConfig as TimedRequestConfig;
    const requestedTimeout = timed.metadata?.requestedTimeout ?? requestConfig.timeout;
    const deadline = timed.initialDeadline ? { ...timed.initialDeadline, policy: timeoutPolicy } : createRequestDeadline(requestedTimeout, timeoutPolicy);
    delete timed.initialDeadline;
    if (deadline) {
      remainingRequestTime(deadline);
    }
    timed.metadata = { startTime, requestedTimeout, redirectCount: timed.metadata?.redirectCount ?? 0 };
    requestConfig.headers['request-start-time'] = startTime;

    // Resolve against the final URL, not the original collection item. The same interceptor
    // also runs on redirects, OAuth token requests and digest authentication retries.
    let target: URL | undefined;
    let explicitPort = false;
    if (options.proxyMode !== undefined && !requestConfig.socketPath && (requestConfig.url || requestConfig.baseURL)) {
      let absolute: string;
      try {
        absolute = instance.getUri({ ...requestConfig, params: null });
        target = new URL(absolute);
      } catch {
        throw new AxiosError('An absolute request URL or a valid baseURL is required', AxiosError.ERR_INVALID_URL, requestConfig);
      }
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        let serialized: string;
        try {
          // Axios's HTTP adapter appends parameters to the parsed path and
          // search, not the original spelling (which can end in an empty ?).
          // Preserve the written default port for route matching and redirects.
          const normalized = resolveRelativeRedirect(absolute);
          const hash = normalized.indexOf('#');
          const pathAndQuery = hash < 0 ? normalized : normalized.slice(0, hash);
          const url = !target.search && pathAndQuery.endsWith('?') ? pathAndQuery.slice(0, -1) : pathAndQuery;
          serialized = instance.getUri({ ...requestConfig, url, baseURL: '', allowAbsoluteUrls: true });
        } catch (error) {
          throw AxiosError.from(error, AxiosError.ERR_BAD_REQUEST, requestConfig);
        }
        try {
          target = new URL(serialized);
          explicitPort = !!target.port || hasPort(writtenAuthority(serialized));
        } catch {
          throw new AxiosError('An absolute request URL or a valid baseURL is required', AxiosError.ERR_INVALID_URL, requestConfig);
        }
        // Non-network URLs retain Axios's own handling of parameters.
        requestConfig.url = serialized;
        requestConfig.baseURL = undefined;
        requestConfig.params = undefined;
      }
    }
    const isNetworkTarget = target && (target.protocol === 'http:' || target.protocol === 'https:');
    // Discovery shares only complete snapshots. Route selection below evaluates
    // each target independently, including concurrent requests and redirects.
    const system = isNetworkTarget && proxyMode === 'system'
      ? await waitForProxyResolution(() => getSystemProxyConfig(target), requestConfig.signal, deadline)
      : undefined;
    const route = target && isNetworkTarget
      ? await waitForProxyResolution(
          () => resolveProxyRoute(target, proxyMode, proxyConfig, system, tlsOptions, requestConfig.signal, deadline, explicitPort),
          requestConfig.signal, deadline
        )
      : undefined;
    if (proxyMode === 'system' && route) {
      options.onSystemRoute?.(route);
    }
    // The instance's default transport is not a previously selected route.
    const previousTransport = requestConfig.transport?.request;
    const previousRoute = previousTransport === defaultTransport.request ? undefined : managedTransports.get(previousTransport);
    const callerOwnsTransport = proxyMode === 'off' && !timeline && previousTransport && !managedTransports.has(previousTransport);
    if (target && route && route.kind !== 'vscode-managed' && !callerOwnsTransport) {
      const proxy = route.kind === 'proxy' ? route.url : undefined;
      const forwardProxy = proxy && target.protocol === 'http:' && !proxy.protocol.startsWith('socks');
      const endpointPort = proxy && (Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : proxy.protocol.startsWith('socks') ? 1080 : 80));
      // Only a forward HTTP proxy receives request headers as proxy headers.
      // Never forward a saved header to a different proxy on a retry/redirect.
      if (!forwardProxy || (previousRoute && (!previousRoute.forwardProxyOrigin ||
          previousRoute.proxyEndpoint?.host !== proxy.hostname ||
          previousRoute.proxyEndpoint?.port !== endpointPort ||
          previousRoute.proxyEndpoint?.secure !== (proxy.protocol === 'https:')))) {
        requestConfig.headers.delete('Proxy-Authorization');
      }
      const cacheKey = target.protocol + '|' + (proxy?.href || '');
      const agentField = target.protocol === 'http:' ? 'httpAgent' : 'httpsAgent';
      const override = proxyMode === 'off' ? requestConfig[agentField] : undefined;
      let agent = override ?? agents.get(cacheKey);
      if (agent == null) {
        agent = createRequestAgent(target, proxy, tlsOptions);
        agents.set(cacheKey, agent);
      }
      requestConfig.proxy = false;
      if (proxyMode !== 'off') {
        requestConfig.httpAgent = undefined;
        requestConfig.httpsAgent = undefined;
      }
      requestConfig[agentField] = agent;
      // An explicit Bruno route must not be replaced by the extension host's proxy agent.
      // Keep the existing per-request TLS, timeout and logging behaviour.
      // A caller-supplied transport is an explicit override in off mode only.
      {
        requestConfig.transport = makeTransport({
          log,
          timeout: requestedTimeout,
          deadline,
          timeoutPolicy,
          signal: requestConfig.signal,
          caCertificatesCount: caCertificatesCount as Partial<CACertificatesCount> | undefined,
          proxyModeMessage: proxy ? proxyModeMessage + ' | ' + proxy.protocol + '//' + proxy.host : proxyModeMessage,
          tlsOptions,
          useExplicitAgent: true,
          callerOwnedAgent: override != null && override !== false && override !== defaultHttpsAgent && ![...agents.values()].includes(override),
          destinationHostname: target.hostname,
          forwardProxyOrigin: forwardProxy ? target.origin : undefined,
          proxyEndpoint: proxy ? {
            host: proxy.hostname,
            port: endpointPort,
            secure: proxy.protocol === 'https:'
          } : undefined
        });
      }
    }

    if (callerOwnsTransport) {
      requestConfig.proxy = false;
      requestConfig.headers.delete('Proxy-Authorization');
    }

    // Refresh the per-hop timeout for the VS Code-managed route as well. A caller's
    // custom transport still takes precedence when no timeline was requested.
    if (!route || route.kind === 'vscode-managed') {
      // The host can choose a direct route on any hop. Only the selected
      // forward proxy above may receive caller-supplied proxy credentials.
      requestConfig.headers.delete('Proxy-Authorization');
      // Redirects and auth retries copy the previous Axios config. An explicit
      // agent from an earlier hop must not escape into the VS Code-managed path.
      if (previousRoute?.useExplicitAgent) {
        requestConfig.httpAgent = undefined;
        requestConfig.httpsAgent = defaultHttpsAgent;
      }
      if (route?.kind === 'vscode-managed') {
        requestConfig.proxy = false;
      }
      if (!requestConfig.transport || timeline || managedTransports.has(requestConfig.transport.request)) {
        const transport = makeTransport({
          log,
          timeout: requestedTimeout,
          deadline,
          timeoutPolicy,
          signal: requestConfig.signal,
          caCertificatesCount: caCertificatesCount as Partial<CACertificatesCount> | undefined,
          proxyModeMessage: route?.kind === 'vscode-managed' ? proxyModeMessage + ' | VS Code-managed' : proxyModeMessage,
          tlsOptions
        });
        requestConfig.transport = transport;
      }
    }

    const transportOptions = managedTransports.get(requestConfig.transport?.request);
    if (requestConfig.data instanceof FormData) {
      const length = await waitForRequestRead(
        (signal) => measureMultipartFiles(requestConfig.data, signal), requestConfig.signal, deadline
      );
      if (length !== undefined && !requestConfig.headers.hasContentLength()) {
        requestConfig.headers.setContentLength(length);
      }
    }
    if (transportOptions?.deadline && !(ntlmConfig && requestConfig.adapter === instance.defaults.adapter)) {
      // The NTLM adapter dispatches multiple HTTP attempts internally. Its
      // individual attempts own their watchdogs instead of the outer call.
      const adapter = requestConfig.adapter;
      requestConfig.adapter = (config) => {
        config.adapter = adapter;

        return dispatchWithDeadline(config, axios.getAdapter(adapter));
      };
    }

    // For long budgets the managed transport owns the full monotonic timer.
    // Disable the adapter's shorter inactivity timer; custom transports still
    // receive a Node-safe timeout because they do not own our deadline.
    if (requestedTimeout != null && requestedTimeout > MAX_TIMER_DELAY_MS) {
      requestConfig.timeout = managedTransports.has(requestConfig.transport?.request) ? 0 : MAX_TIMER_DELAY_MS;
    }

    if (!timeline) {
      return requestConfig;
    }

    log('separator');
    log('info', `Preparing request to ${requestConfig.url}`);
    log('info', `Current time is ${new Date().toISOString()}`);
    log('request', `${(requestConfig.method || 'get').toUpperCase()} ${requestConfig.url}`);

    const requestBody = stringifyRequestBody(requestConfig);
    if (requestBody) {
      log('requestData', requestBody);
    }

    // Headers and the proxy line are logged from the request the transport creates, where the wire set is complete.
    return requestConfig;
  });

  instance.interceptors.response.use(
    (response: AxiosResponse) => {
      const elapsedMs = getElapsedMs(response.config);
      const httpVersion = getHttpVersion(response);
      if (httpVersion?.startsWith('2')) {
        log('info', 'Using HTTP/2, server supports multiplexing');
      }
      log('response', `HTTP/${httpVersion || '1.1'} ${response.status} ${response.statusText}`);
      logResponseHeaders(response.headers as unknown as Record<string, unknown>, elapsedMs);
      log('info', `Request completed in ${elapsedMs} ms`);

      if (response.config.url && shouldStoreCookies()) {
        saveCookies(response.config.url, response.headers as Record<string, string | string[]>);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers['location'];
        if (location) {
          (response as unknown as { redirectLocation: string }).redirectLocation = location;
        }
      }
      return response;
    },
    async (error: AxiosError) => {
      const originalRequest = error.config as InternalAxiosRequestConfig & {
        _retry?: boolean;
        _originalMultipartData?: unknown;
        collectionPath?: string;
      };

      const elapsedMs = getElapsedMs(error.config);

      log('error', 'there was an error executing the request!');

      if (error.response) {
        const httpVersion = getHttpVersion(error.response);
        log('response', `HTTP/${httpVersion || '1.1'} ${error.response.status} ${error.response.statusText}`);
        logResponseHeaders(error.response.headers as unknown as Record<string, unknown>, elapsedMs);
      } else {
        const cause = describeError(error.cause);
        if (cause) {
          log('error', cause);
        }
        const aggregatedErrors = describeError((error as { errors?: unknown }).errors);
        if (aggregatedErrors) {
          log('error', aggregatedErrors);
        }
      }

      if (!originalRequest) {
        return Promise.reject(error);
      }

      if (error.response && redirectResponseCodes.includes(error.response.status)) {
        log('info', `Request completed in ${elapsedMs} ms`);

        if (originalRequest.url && shouldStoreCookies()) {
          saveCookies(originalRequest.url, error.response.headers as Record<string, string | string[]>);
        }

        const redirectCount = (originalRequest as TimedRequestConfig).metadata?.redirectCount ?? 0;
        if (redirectCount >= requestMaxRedirects) {
          return Promise.reject(error);
        }

        const locationHeader = error.response.headers['location'];
        if (!locationHeader) {
          return Promise.reject(error);
        }

        let redirectUrl = locationHeader;
        if (!locationHeader.match(/^https?:\/\//i)) {
          try {
            redirectUrl = resolveRelativeRedirect(locationHeader, originalRequest.url);
          } catch {
            redirectUrl = locationHeader;
          }
          log('info', `Resolving relative redirect URL: ${locationHeader} → ${redirectUrl}`);
        }

        const requestConfig: AxiosRequestConfig & Pick<TimedRequestConfig, 'metadata'> = {
          ...originalRequest,
          url: redirectUrl,
          headers: { ...originalRequest.headers },
          metadata: { ...(originalRequest as TimedRequestConfig).metadata, startTime: Date.now(), redirectCount: redirectCount + 1 }
        };

        // A redirect before the first challenge still carries our private
        // adapter. Re-enter NTLM only for the same origin. The shared
        // redirect policy below handles already authenticated requests.
        if (typeof requestConfig.adapter === 'function' && ntlmAdapters.has(requestConfig.adapter)) {
          if (isSameOrigin(originalRequest.url || '', redirectUrl)) {
            delete requestConfig.adapter;
          } else {
            requestConfig.adapter = 'http';
          }
        }
        if (originalRequest.url) {
          handleNtlmRedirect(requestConfig, originalRequest.url, redirectUrl, true);
        }
        
        if (!isSameOrigin(originalRequest.url || '', redirectUrl)) {
          for (const name of Object.keys(requestConfig.headers || {})) {
            // Header names starting with x-amz- (any case), such as X-Amz-Date and X-Amz-Security-Token, belong to the AWS signature
            if (/^x-amz-/i.test(name)) {
              delete (requestConfig.headers as Record<string, unknown>)[name];
            }
          }
          (requestConfig as { __skipAwsV4Sign?: boolean }).__skipAwsV4Sign = true;
        }

        const statusCode = error.response.status;
        const originalMethod = (originalRequest.method || 'get').toLowerCase();
        const previousRequest = error.response.request;
        const unfinishedUpload = previousRequest instanceof http.ClientRequest && !previousRequest.writableFinished;
        const previousBody = error.response.data;
        // Drain only a fully received response; a partial redirect must not
        // retain its socket or deadline while the next hop runs.
        if (previousBody instanceof Readable) {
          // This redirect discards the body, including any decoder failure.
          previousBody.on('error', () => {});
          if (!unfinishedUpload && previousRequest instanceof http.ClientRequest && (previousRequest as http.ClientRequest & { res?: http.IncomingMessage }).res?.complete) {
            previousBody.resume();
          } else {
            previousBody.destroy();
            if (previousRequest instanceof http.ClientRequest && !previousRequest.destroyed) {
              previousRequest.destroy();
            }
          }
        }
        if (unfinishedUpload) {
          if (!previousRequest.destroyed) {
            previousRequest.destroy();
          }
          void releaseFormData(originalRequest.data);
        }

        if ([301, 302, 303].includes(statusCode) && originalMethod !== 'head') {
          requestConfig.method = 'get';
          requestConfig.data = undefined;
          if (requestConfig.headers) {
            delete requestConfig.headers['content-length'];
            delete requestConfig.headers['Content-Length'];
            delete requestConfig.headers['content-type'];
            delete requestConfig.headers['Content-Type'];
          }
          log('info', `Changed method from ${originalMethod.toUpperCase()} to GET for ${statusCode} redirect and removed request body`);
        } else {
          if (requestConfig.data && typeof requestConfig.data === 'object' &&
              requestConfig.data.constructor && requestConfig.data.constructor.name === 'FormData') {
            const formData = requestConfig.data as { _released?: boolean; _streams?: unknown[] };
            if (unfinishedUpload || formData._released || (formData._streams && formData._streams.length === 0)) {
              if (originalRequest._originalMultipartData && (originalRequest.collectionPath || collectionPath)) {
                // The replay owns a fresh per-hop budget, including waiting
                // for its predecessor's descriptor reservations to settle.
                const replayDeadline = createRequestDeadline(
                  (originalRequest as TimedRequestConfig).metadata?.requestedTimeout ?? originalRequest.timeout,
                  { timeoutErrorMessage: originalRequest.timeoutErrorMessage, transitional: originalRequest.transitional }
                );
                await waitForProxyResolution(() => releaseFormData(originalRequest.data), originalRequest.signal, replayDeadline);
                Object.assign(requestConfig, { initialDeadline: replayDeadline });
                log('info', `Recreating consumed FormData for ${statusCode} redirect`);
                const recreatedForm = createFormData(
                  originalRequest._originalMultipartData as Array<{ name: string; type: string; value: string; contentType?: string }>,
                  originalRequest.collectionPath || collectionPath || ''
                );
                multipartForms.add(recreatedForm);
                requestConfig.data = recreatedForm;
                const formHeaders = recreatedForm.getHeaders();
                for (const name of Object.keys(requestConfig.headers || {})) {
                  if (/^content-(?:length|type)$/i.test(name)) {
                    delete requestConfig.headers![name];
                  }
                }
                Object.assign(requestConfig.headers || {}, formHeaders);
              } else {
                throw new AxiosError('Cannot replay multipart body after redirect without original fields', AxiosError.ERR_BAD_REQUEST, originalRequest);
              }
            }
          }
        }

        if (shouldSendCookies()) {
          const cookieString = getCookieStringForUrl(redirectUrl);
          if (cookieString && requestConfig.headers) {
            requestConfig.headers['cookie'] = cookieString;
          }
        }

        // Repeated once more by the transport, as the desktop app does for every hop.
        log('info', proxyModeMessage);
        if (/^https:/i.test(redirectUrl)) {
          log('info', sslValidationMessage(tlsOptions.rejectUnauthorized));
        }

        return instance(requestConfig);
      }

      return Promise.reject(error);
    }
  );

  // Registered last so the challenge is logged as its own hop before this retries.
  if (digestConfig && digestConfig.username && digestConfig.password) {
    // The pinned helper accesses error.config._retry even for failures
    // before dispatch. Only offer it an actual challenge with a request.
    const use: DigestClient['interceptors']['response']['use'] = (fulfilled, rejected) =>
      instance.interceptors.response.use(fulfilled, (error) =>
        rejected && error?.config && error.response?.status === 401 ? rejected(error) : Promise.reject(error));
    const retry = (config: InternalAxiosRequestConfig) => instance(config);
    addDigestInterceptor(Object.assign(retry, { interceptors: { response: { use } } }), { digestConfig });
  }

  if (ntlmConfig) {
    const credentials: NtlmCredentials = {
      username: ntlmConfig.username,
      password: ntlmConfig.password,
      domain: ntlmConfig.domain || ''
    };
    const ntlmClient = NtlmClient(credentials, { httpAgent: ntlmHttpAgent, httpsAgent: defaultHttpsAgent });
    // axios-ntlm retries via its own instance. Preserve the first hop's remaining
    // deadline, then refresh it per HTTP authentication attempt without changing
    // the selected route or its connection-oriented NTLM agent.
    const dispatchedTransports = new WeakSet<object>();
    type Challenge = { response: AxiosResponse; stream: Readable; error?: Error; observeError: (error: Error) => void };
    // Each outer adapter call has its own function identity, even when
    // requests share a caller-provided transport.
    const pendingChallenges = new WeakMap<object, Challenge>();
    ntlmClient.interceptors.request.use(async (config) => {
      const adapter = config.adapter;
      const challenge = typeof adapter === 'function' ? pendingChallenges.get(adapter) : undefined;
      if (challenge) {
        pendingChallenges.delete(adapter as object);
        try {
          if (challenge.error) {
            throw challenge.error;
          }
          await readResponseBody(challenge.stream, challenge.response.request, config.signal, false);
          await finishResponseUpload(challenge.response.request, config.signal);
        } finally {
          challenge.stream.off('error', challenge.observeError);
          challenge.response.data = challenge.stream;
        }
      }
      const request = config.transport?.request;
      const transportOptions = request && managedTransports.get(request);
      if (transportOptions) {
        if (dispatchedTransports.has(request)) {
          const previous = ntlmRequests.get(request);
          const failure = previous && getRequestDeadlineFailure(previous);
          if (failure) {
            if (!previous.destroyed) {
              previous.destroy(failure);
            }
            throw failure;
          }
          const timeoutPolicy = { timeoutErrorMessage: config.timeoutErrorMessage, transitional: config.transitional };
          config.transport = makeTransport({
            ...transportOptions,
            timeout: (config as TimedRequestConfig).metadata?.requestedTimeout ?? config.timeout,
            deadline: createRequestDeadline((config as TimedRequestConfig).metadata?.requestedTimeout ?? config.timeout, timeoutPolicy),
            timeoutPolicy,
            signal: config.signal
          });
        }
        dispatchedTransports.add(config.transport.request);
      }

      return config;
    });
    const httpAdapter = axios.getAdapter('http');
    instance.defaults.adapter = async (requestConfig) => {
      const adapter = async (config: InternalAxiosRequestConfig) => {
        try {
          return await dispatchWithDeadline(config, httpAdapter);
        } catch (error) {
          const response = (error as AxiosError)?.response;
          const header = response?.headers['www-authenticate'];
          if (response?.status === 401 && typeof header === 'string' &&
              header.includes('NTLM') && config.headers['X-retry'] !== 'false' &&
              config.responseType === 'stream' && response.data instanceof Readable) {
            const stream = response.data;
            const challenge: Challenge = {
              response, stream,
              observeError: (failure) => {
                // Classify at the first stream error, not at the later retry.
                challenge.error ??= getRequestDeadlineFailure(response.request, monotonicNow()) || failure;
              }
            };
            stream.on('error', challenge.observeError);
            pendingChallenges.set(adapter, challenge);
            // axios-ntlm 1.4.6 parses the challenge before retrying, but
            // its close-only drain can strand a rejected response. Leave
            // parsing to the library and drain only on its next dispatch.
            response.data = undefined;
          }
          throw error;
        }
      };
      ntlmAdapters.add(adapter);
      try {
        return await ntlmClient.request({
          ...requestConfig,
          headers: { ...requestConfig.headers },
          adapter
        });
      } finally {
        const challenge = pendingChallenges.get(adapter);
        if (challenge) {
          pendingChallenges.delete(adapter);
          challenge.response.data = challenge.stream;
          // A malformed challenge was never accepted for retry. Dispose
          // its body without waiting for an untrusted peer to finish it.
          if (!challenge.stream.readableEnded && !challenge.stream.closed) {
            challenge.stream.once('close', () => challenge.stream.off('error', challenge.observeError));
            challenge.stream.destroy();
            const request = challenge.response.request as http.ClientRequest | undefined;
            if (request && !request.destroyed) {
              request.destroy();
            }
          } else {
            challenge.stream.off('error', challenge.observeError);
          }
        }
      }
    };
  }

  // The caller owns the complete request chain, including response streams.
  // Do not destroy these agents in an interceptor: redirects and NTLM may reuse them.
  return Object.assign(instance, {
    dispose: () => {
      for (const agent of agents.values()) agent.destroy();
      agents.clear();
      defaultHttpsAgent.destroy();
      ntlmHttpAgent?.destroy();
      for (const form of multipartForms) releaseFormData(form);
      multipartForms.clear();
    }
  });
};

/** The TLS and proxy options of `createAxiosInstance`, from the result of `getCertsAndProxyConfig`. */
const axiosOptionsFromCertsAndProxyConfig = ({
  httpsAgentRequestFields,
  proxyMode,
  proxyConfig
}: CertsAndProxyConfigResult): Pick<AxiosInstanceOptions, 'httpsAgentOptions' | 'proxyMode' | 'proxyConfig'> => ({
  httpsAgentOptions: { ...httpsAgentRequestFields },
  proxyMode,
  proxyConfig: proxyMode === 'on' ? proxyConfig : undefined
});

export default createAxiosInstance;
export {
  createAxiosInstance,
  axiosOptionsFromCertsAndProxyConfig,
  AxiosInstanceOptions
};
