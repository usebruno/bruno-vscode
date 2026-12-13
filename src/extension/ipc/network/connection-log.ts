import http from 'http';
import https from 'https';
import { CanceledError, type AxiosRequestConfig } from 'axios';
import { supportsProxyCancellation } from './proxy-connection';
import { createRequestDeadline, observeOutgoingRequest, recordResponseCompletion, recordResponseTeardownTimeout, preserveOutgoingBackpressure, pendingProxyConnections, remainingRequestTime, requestTimeLeft, requestTimeoutError, scheduleRequestDeadline, type RequestDeadline, type TimeoutPolicy } from './request-lifecycle';
import type { ClientRequest, RequestOptions } from 'http';
import type { PeerCertificate, TLSSocket } from 'tls';
import { isIP, type Socket } from 'net';
import type { NetworkLogEntry } from '@bruno-types';
import type { CACertificatesCount } from './cert-utils';

type LogEntry = (type: NetworkLogEntry['type'], message: string) => void;

export interface ConnectionLogOptions {
  log: LogEntry;
  timeout?: number;
  deadline?: RequestDeadline;
  timeoutPolicy?: TimeoutPolicy;
  onPendingTimeout?: (error: Error) => void;
  onDispatch?: () => void;
  signal?: AxiosRequestConfig['signal'];
  caCertificatesCount?: Partial<CACertificatesCount>;
  proxyModeMessage: string;
  /** Destination TLS options, applied per HTTPS request even when VS Code owns the agent. */
  tlsOptions?: https.AgentOptions;
  useExplicitAgent?: boolean;
  /** Stock agent-base agents may infer protocol from the Node HTTPS call stack. */
  callerOwnedAgent?: boolean;
  /** URL destination hostname, independent of the HTTP Host header. */
  destinationHostname?: string;
  /** Origin from the request URL, not the potentially overridden Host header. */
  forwardProxyOrigin?: string;
  proxyEndpoint?: { host: string; port: number; secure?: boolean };
}

export const sslValidationMessage = (rejectUnauthorized?: boolean): string =>
  `SSL validation: ${rejectUnauthorized === false ? 'disabled' : 'enabled'}`;

interface ConnectionTarget {
  host: string;
  port: number;
  isHttps: boolean;
}

// Node sends no ALPN extension unless asked; this is what gets reported as offered.
const DEFAULT_ALPN_PROTOCOLS = ['h2', 'http/1.1'];

const MASK_CHAR = '*';

/** Proxy credentials may be injected by the agent; never log their value. */
const maskProxyCredential = (name: string, value: string): string =>
  name.toLowerCase() === 'proxy-authorization' ? MASK_CHAR.repeat(value.length) : value;

const formatDistinguishedName = (fields: Record<string, string | string[]>): string =>
  Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(', ');

const logSecureConnection = (socket: TLSSocket, log: LogEntry): void => {
  const protocol = socket.getProtocol?.() || 'SSL/TLS';
  const cipher = socket.getCipher?.();
  log('tls', `SSL connection using ${protocol} / ${cipher ? `${cipher.name} (${cipher.version})` : 'Unknown cipher'}`);
  log('tls', `ALPN: server accepted ${socket.alpnProtocol || 'None'}`);

  const certificate = socket.getPeerCertificate?.(true) as PeerCertificate | undefined;
  if (!certificate) {
    return;
  }

  log('tls', 'Server certificate:');
  if (certificate.subject) {
    log('tls', ` subject: ${formatDistinguishedName(certificate.subject as unknown as Record<string, string>)}`);
  }
  if (certificate.valid_from) {
    log('tls', ` start date: ${certificate.valid_from}`);
  }
  if (certificate.valid_to) {
    log('tls', ` expire date: ${certificate.valid_to}`);
  }
  if (certificate.subjectaltname) {
    log('tls', ` subjectAltName: ${certificate.subjectaltname}`);
  }
  if (certificate.issuer) {
    log('tls', ` issuer: ${formatDistinguishedName(certificate.issuer as unknown as Record<string, string>)}`);
  }

  log('tls', socket.authorized !== false
    ? 'SSL certificate verify ok.'
    : 'SSL certificate verification skipped (rejectUnauthorized: false).');
};

/**
 * The axios config a request interceptor sees is not yet the wire set: `Content-Length` and
 * `Accept-Encoding` are added by the http adapter and `Host` by Node, so the headers are read back off
 * the request instead. `getRawHeaderNames` keeps the casing and the order they are written in.
 */
export const logRequestHeaders = (request: ClientRequest, log: LogEntry): void => {
  const names = request.getRawHeaderNames();
  names.forEach((name) => log('requestHeader', `${name}: ${maskProxyCredential(name, String(request.getHeader(name)))}`));

  // Node writes this one straight into the header block from the agent, never through setHeader.
  if (!names.some((name) => name.toLowerCase() === 'connection')) {
    log('requestHeader', `Connection: ${request.shouldKeepAlive ? 'keep-alive' : 'close'}`);
  }
};

/**
 * Observe the actual request socket for both VS Code-managed connections and explicit Bruno
 * proxy agents, including tunnels and pooled sockets.
 */
export const logConnection = (
  request: ClientRequest,
  { host, port, isHttps }: ConnectionTarget,
  { log, tlsOptions, caCertificatesCount, proxyEndpoint, useExplicitAgent }: ConnectionLogOptions
): void => {
  if (isHttps) {
    log('info', sslValidationMessage(tlsOptions?.rejectUnauthorized));
  }

  request.on('socket', (socket: Socket) => {
    // Node marks a pooled request before assigning its socket.
    if (request.reusedSocket) {
      return;
    }

    // Explicit proxy agents log the attempt when connect() starts, including
    // attempts that fail before socket assignment.
    if (proxyEndpoint && !useExplicitAgent) {
      log('info', `Trying ${host}:${port}...`);
    }
    const tlsSocket = socket as TLSSocket;
    const tunneledTls = Boolean(proxyEndpoint && isHttps && tlsSocket.encrypted);
    if (!socket.connecting && proxyEndpoint && socket.remoteAddress) {
      log('info', `Connected to ${host} (${socket.remoteAddress}) port ${socket.remotePort || port}`);
    }
    if (!socket.connecting && !tunneledTls) {
      return;
    }

    if (isHttps) {
      // Explicit Node proxy transports do not configure a destination ALPN
      // offer, and HTTPS forward proxies do not configure one either.
      // Preserve the legacy VS Code-managed trace; report the negotiated result
      // from the TLS socket for explicit routes without inventing an offer.
      if (!proxyEndpoint && !useExplicitAgent) {
        log('tls', `ALPN: offers ${DEFAULT_ALPN_PROTOCOLS.join(', ')}`);
      }
      const { root = 0, system = 0, extra = 0, custom = 0 } = caCertificatesCount || {};
      log('tls', `CA Certificates: ${root} root, ${system} system, ${extra} extra, ${custom} custom`);
    }
    if (!proxyEndpoint) {
      log('info', `Trying ${host}:${port}...`);
    }

    const onLookup = (error: Error | null, address: string, _family: unknown, lookupHost: string) => {
      log(error ? 'error' : 'info', error
        ? `DNS lookup error for ${lookupHost}: ${error.message}`
        : `DNS lookup: ${lookupHost} -> ${address}`);
    };
    const onConnect = () => {
      log('info', `Connected to ${host} (${socket.remoteAddress || host}) port ${socket.remotePort || port}`);
    };
    const onSecureConnect = () => logSecureConnection(socket as TLSSocket, log);
    const onError = (error: Error) => log('error', `Socket error: ${error.message}`);

    if (socket.connecting) {
      socket.on('lookup', onLookup);
      socket.on('connect', onConnect);
    }
    // The proxy agent may hand off a TLS socket before or after verification.
    if (tunneledTls && (tlsSocket.authorized || tlsSocket.authorizationError)) {
      onSecureConnect();
    } else {
      socket.once('secureConnect', onSecureConnect);
    }
    socket.on('error', onError);

    // A kept-alive socket outlives the request; late events must not reach a finished timeline.
    request.once('close', () => {
      socket.off('lookup', onLookup);
      socket.off('connect', onConnect);
      socket.off('secureConnect', onSecureConnect);
      socket.off('error', onError);
    });
  });
};

/**
 * Axios arms its own transport timer until the response starts. Keep that
 * deadline for connection setup, and for the remaining upload when a final
 * response arrives before the request finishes sending.
 */
const armRequestTimeout = (
  request: ClientRequest, deadline: RequestDeadline, options: ConnectionLogOptions, pendingConnection?: AbortController
): (() => void) => {
  const expire = () => {
    const error = requestTimeoutError(deadline.timeout, deadline.policy);
    recordResponseTeardownTimeout(request, error);
    // Before socket assignment the agent owns the connection. Its rejection is delivered
    // through agent-base's createSocket callback; destroy() alone cannot close that socket.
    if (pendingConnection && pendingProxyConnections.has(request)) {
      pendingConnection.abort(error);
    } else {
      // Node defers a destroy error until the agent supplies a socket.
      // Settle the adapter directly if a caller-owned agent never does.
      if (!request.socket && !request.destroyed) {
        options.onPendingTimeout?.(error);
      }
      request.destroy(error);
    }
  };
  // Construction may have consumed the budget. Deliver the error through
  // the request/agent rather than throwing with an orphaned request.
  const cancel = scheduleRequestDeadline(deadline, expire);
  // Node can assign a pooled socket on the next tick and flush buffered
  // bytes before the timer runs. At this point the request owns the socket.
  const checkSocketDeadline = () => {
    if (!request.destroyed && requestTimeLeft(deadline) <= 0) {
      cancel();
      expire();
    }
  };
  request.once('socket', checkSocketDeadline);
  const clear = () => {
    cancel();
    request.off('socket', checkSocketDeadline);
    request.off('close', clear);
  };
  request.once('close', clear);

  return clear;
};

/** Use the Node transport for logging and preserve explicit Bruno routing when selected. */
export const createConnectionLoggingTransport = (options: ConnectionLogOptions) => ({
  request: (requestOptions: RequestOptions, callback?: (response: http.IncomingMessage) => void): ClientRequest => {
    // Select the transport from the adapter's request options. Explicit proxy agents own the route.
    const isHttps = (requestOptions.protocol || '').startsWith('https');
    const transport = isHttps ? https : http;

    // Reject an already-expired deadline before constructing a request.
    if (options.deadline) {
      remainingRequestTime(options.deadline);
    }
    let clearRequestTimeout: (() => void) | undefined;
    // HttpProxyAgent resolves relative paths against the Host header. Give it an
    // absolute request-target instead, preserving the user-supplied Host header.
    const hostname = options.destinationHostname?.replace(/^\[|\]$/g, '');
    const sendOptions = isHttps ? {
      ...requestOptions, ...options.tlsOptions,
      ...(options.useExplicitAgent && hostname && { servername: isIP(hostname) ? '' : hostname })
    } : {
      ...requestOptions,
      ...(options.forwardProxyOrigin && { path: options.forwardProxyOrigin + (requestOptions.path || '/') })
    };
    const deadline = options.deadline || createRequestDeadline(options.timeout, options.timeoutPolicy);
    const onResponse = (response: http.IncomingMessage) => {
      // The deadline covers the entire exchange, not just response headers.
      // Keep it active until both the response and upload have settled.
      if (deadline && requestTimeLeft(deadline) <= 0) {
        clearRequestTimeout?.();
        const error = requestTimeoutError(deadline.timeout, deadline.policy);
        recordResponseTeardownTimeout(request, error);
        request.destroy(error);
        response.destroy();

        return;
      }
      let responseEnded = response.readableEnded;
      const clearIfComplete = () => {
        if (responseEnded && request.writableFinished) {
          clearRequestTimeout?.();
        }
      };
      response.once('end', () => {
        recordResponseCompletion(request, deadline, response);
        responseEnded = true;
        clearIfComplete();
      });
      if (!request.writableFinished) {
        request.once('finish', clearIfComplete);
        preserveOutgoingBackpressure(request, response);
      }
      clearIfComplete();
      callback?.(response);
    };
    // VS Code may replace the supplied agent in its patched http(s).request. Bypass that
    // patch for explicit Bruno routes, including direct connections with proxy disabled.
    // For agent: false, ClientRequest creates a one-use agent from the
    // protocol default. Supply the same HTTPS default as https.request.
    const request = options.useExplicitAgent && !options.callerOwnedAgent && sendOptions.agent != null
      ? new http.ClientRequest(isHttps && sendOptions.agent === false
        ? { ...sendOptions, _defaultAgent: https.globalAgent } : sendOptions, onResponse)
      : transport.request(sendOptions, onResponse);
    observeOutgoingRequest(request, deadline ?? (options.timeout === 0 ? null : undefined));
    const pendingConnection = options.useExplicitAgent && !request.reusedSocket &&
      supportsProxyCancellation(sendOptions.agent) ? new AbortController() : undefined;
    if (pendingConnection) {
      pendingProxyConnections.set(request, {
        signal: pendingConnection.signal,
        deadline,
        onStart: () => {
          if (options.proxyEndpoint) {
            options.log('info', `Trying ${options.proxyEndpoint.host}:${options.proxyEndpoint.port}...`);
          }
        }
      });
      const onAbort = () => pendingConnection.abort(new CanceledError());
      const clearPending = () => {
        pendingProxyConnections.delete(request);
        options.signal?.removeEventListener?.('abort', onAbort);
        request.off('socket', clearPending);
        request.off('close', onClose);
      };
      const onClose = () => {
        onAbort();
        clearPending();
      };
      options.signal?.addEventListener?.('abort', onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
      }
      request.once('socket', clearPending);
      request.once('close', onClose);
    }
    if (deadline) {
      clearRequestTimeout = armRequestTimeout(request, deadline, options, pendingConnection);
      options.onDispatch?.();
    }

    logRequestHeaders(request, options.log);

    // Sits between the header block and the connection trace, where the desktop app puts it.
    options.log('info', options.proxyModeMessage);

    const host = options.proxyEndpoint?.host || requestOptions.hostname || requestOptions.host;
    if (host && !requestOptions.socketPath) {
      const port = options.proxyEndpoint?.port || Number(requestOptions.port) || (isHttps ? 443 : 80);
      // A forward HTTPS proxy is the TLS peer even for an HTTP destination.
      // CONNECT exposes the destination's TLS socket only; do not claim to
      // have inspected the proxy's separate TLS handshake in that case.
      const forwardProxyTls = !isHttps && Boolean(options.proxyEndpoint?.secure);
      if (forwardProxyTls) {
        options.log('info', 'TLS peer: HTTPS proxy');
      }
      logConnection(request, { host, port, isHttps: isHttps || forwardProxyTls }, options);
    }

    return request;
  }
});
