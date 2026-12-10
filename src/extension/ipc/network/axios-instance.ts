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
import { MultipartField, createFormData, formatMultipartData, releaseFormData } from '../../utils/form-data';
import { createConnectionLoggingTransport, sslValidationMessage, type ConnectionLogOptions } from './connection-log';
import { createRequestDeadline, MAX_TIMER_DELAY_MS, waitForProxyResolution } from './request-lifecycle';
import type { CACertificatesCount, CertsAndProxyConfigResult } from './cert-utils';
import { createRequestAgent, getSystemProxyConfig, resolveProxyRoute, type ProxyConfig } from './proxy-utils';

// Import digest auth helper using require due to type declaration issues in @usebruno/requests
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { addDigestInterceptor, handleNtlmRedirect } = require('@usebruno/requests') as {
  addDigestInterceptor: (axiosInstance: AxiosInstance, request: { digestConfig: { username?: string; password?: string } }) => void;
  handleNtlmRedirect: (requestConfig: AxiosRequestConfig, fromUrl: string, redirectUrl: string, forwardAuthorizationHeader: boolean) => void;
};

const redirectResponseCodes = [301, 302, 303, 307, 308];

/** Set per hop, so a redirect chain times each request. */
type TimedRequestConfig = InternalAxiosRequestConfig & { metadata?: { startTime: number; requestedTimeout?: number } };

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
  const makeTransport = (transportOptions: ConnectionLogOptions) => {
    const transport = createConnectionLoggingTransport(transportOptions);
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
    const requestedTimeout = (requestConfig as TimedRequestConfig).metadata?.requestedTimeout ?? requestConfig.timeout;
    const deadline = createRequestDeadline(requestedTimeout, timeoutPolicy);
    (requestConfig as TimedRequestConfig).metadata = { startTime, requestedTimeout };
    requestConfig.headers['request-start-time'] = startTime;

    // Resolve against the final URL, not the original collection item. The same interceptor
    // also runs on redirects, OAuth token requests and digest authentication retries.
    let target: URL | undefined;
    if (options.proxyMode !== undefined && (requestConfig.url || requestConfig.baseURL)) {
      try {
        target = new URL(instance.getUri({ ...requestConfig, params: null }));
      } catch {
        throw new AxiosError('An absolute request URL or a valid baseURL is required', AxiosError.ERR_INVALID_URL, requestConfig);
      }
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        let serialized: string;
        try {
          serialized = instance.getUri(requestConfig);
        } catch (error) {
          throw AxiosError.from(error, AxiosError.ERR_BAD_REQUEST, requestConfig);
        }
        try {
          target = new URL(serialized);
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
          () => resolveProxyRoute(target, proxyMode, proxyConfig, system, tlsOptions, requestConfig.signal, deadline),
          requestConfig.signal, deadline
        )
      : undefined;
    // The instance's default transport is not a previously selected route.
    const previousTransport = requestConfig.transport?.request;
    const previousRoute = previousTransport === defaultTransport.request ? undefined : managedTransports.get(previousTransport);
    if (target && route && route.kind !== 'vscode-managed') {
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
      let agent = agents.get(cacheKey);
      if (!agent) {
        agent = createRequestAgent(target, proxy, tlsOptions);
        agents.set(cacheKey, agent);
      }
      requestConfig.proxy = false;
      requestConfig.httpAgent = target.protocol === 'http:' ? agent : undefined;
      requestConfig.httpsAgent = target.protocol === 'https:' ? agent : undefined;
      // An explicit Bruno route must not be replaced by the extension host's proxy agent.
      // Keep the existing per-request TLS, timeout and logging behaviour.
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
        destinationHostname: target.hostname,
        forwardProxyOrigin: forwardProxy ? target.origin : undefined,
        proxyEndpoint: proxy ? {
          host: proxy.hostname,
          port: endpointPort,
          secure: proxy.protocol === 'https:'
        } : undefined
      });
    }

    // Refresh the per-hop timeout for the VS Code-managed route as well. A caller's
    // custom transport still takes precedence when no timeline was requested.
    if (!route || route.kind === 'vscode-managed') {
      // Redirects and auth retries copy the previous Axios config. An explicit
      // agent from an earlier hop must not escape into the VS Code-managed path.
      if (previousRoute?.useExplicitAgent) {
        requestConfig.headers.delete('Proxy-Authorization');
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

  let redirectCount = 0;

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

      redirectCount = 0;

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

        if (redirectCount >= requestMaxRedirects) {
          redirectCount = 0;
          return Promise.reject(error);
        }

        redirectCount++;

        const locationHeader = error.response.headers['location'];
        if (!locationHeader) {
          return Promise.reject(error);
        }

        let redirectUrl = locationHeader;
        if (!locationHeader.match(/^https?:\/\//i)) {
          try {
            redirectUrl = new URL(locationHeader, originalRequest.url).toString();
          } catch {
            redirectUrl = locationHeader;
          }
          log('info', `Resolving relative redirect URL: ${locationHeader} → ${redirectUrl}`);
        }

        const requestConfig: AxiosRequestConfig = {
          ...originalRequest,
          url: redirectUrl,
          headers: { ...originalRequest.headers }
        };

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
          if (!unfinishedUpload && previousRequest instanceof http.ClientRequest && previousRequest.res?.complete) {
            previousBody.resume();
          } else {
            previousBody.destroy();
            if (previousRequest instanceof http.ClientRequest && !previousRequest.destroyed) {
              previousRequest.destroy();
            }
          }
        }
        if (unfinishedUpload) {
          releaseFormData(originalRequest.data);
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
    addDigestInterceptor(instance, { digestConfig });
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
    ntlmClient.interceptors.request.use((config) => {
      const request = config.transport?.request;
      const transportOptions = request && managedTransports.get(request);
      if (transportOptions) {
        if (dispatchedTransports.has(request)) {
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
    instance.defaults.adapter = (requestConfig) => ntlmClient.request({
      ...requestConfig,
      headers: { ...requestConfig.headers },
      adapter: axios.getAdapter('http')
    });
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
