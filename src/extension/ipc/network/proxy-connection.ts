import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import dns from 'dns';
import { once } from 'events';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { SocksClient } from 'socks';
import { pendingProxyConnections, monotonicNow, remainingRequestTime, requestTimeoutError, type RequestDeadline, waitForProxyResolution } from './request-lifecycle';

// Preserve the SOCKS library's default connect/handshake timeout when the
// request has no shorter deadline. TCP setup is included in this budget.
const DEFAULT_SOCKS_TIMEOUT = 30_000;

export const classifyProxyConnectionFailure = (error: unknown, signal?: AbortSignal, deadline?: RequestDeadline): unknown => {
  if (signal?.aborted) {
    return signal.reason;
  }
  if (deadline && monotonicNow() >= deadline.expiresAt) {
    return requestTimeoutError(deadline.timeout, deadline.policy);
  }

  return error;
};

// ClientRequest may flush buffered bytes immediately on socket assignment.
// Wait for the destination handshake and reject a stale connection first.
const waitForDestinationTls = async (socket: tls.TLSSocket, signal: AbortSignal, deadline?: RequestDeadline): Promise<void> => {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off('secureConnect', ready);
      socket.off('error', fail);
      socket.off('close', closed);
      signal.removeEventListener('abort', abort);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const closed = () => fail(Object.assign(new Error('Destination closed during TLS negotiation'), { code: 'ECONNRESET' }));
    const abort = () => fail(signal.reason);
    socket.once('secureConnect', ready);
    socket.once('error', fail);
    socket.once('close', closed);
    signal.addEventListener('abort', abort, { once: true });
    if (socket.destroyed) {
      closed();
    }
  });
  signal.throwIfAborted();
  if (deadline) {
    remainingRequestTime(deadline);
  }
};

/** Own the SOCKS socket until handoff so abort can close it before ClientRequest owns it.
 * The library still implements SOCKS4/4a/5/5h negotiation and authentication. */
const connectSocks = async (
  agent: SocksProxyAgent,
  request: http.ClientRequest,
  options: Parameters<SocksProxyAgent['connect']>[1],
  signal: AbortSignal, deadline?: RequestDeadline
): Promise<net.Socket> => {
  signal.throwIfAborted();
  const { host, port, lookup = dns.lookup } = options;
  if (!host) {
    throw new Error('No host defined');
  }

  let socket: net.Socket | undefined;
  let tunnel: tls.TLSSocket | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    signal.removeEventListener('abort', abort);
    request.off('socket', release);
    request.off('close', release);
  };
  const abort = () => {
    tunnel?.destroy();
    socket?.destroy();
  };

  try {
    const destination = agent.shouldLookup
      ? await waitForProxyResolution(() => new Promise<string>((resolve, reject) => {
        lookup(host, { all: false, ...(agent.proxy.type === 4 && { family: 4 }) }, (error, address) => {
          if (error) {
            reject(error);
          } else if (typeof address === 'string') {
            resolve(address);
          } else {
            reject(new Error('Expected a single DNS address'));
          }
        });
      }), signal, deadline)
      : host;
    signal.throwIfAborted();

    if (deadline) {
      remainingRequestTime(deadline);
    }
    const handshakeTimeout = agent.timeout || DEFAULT_SOCKS_TIMEOUT;
    const handshakeEnd = monotonicNow() + handshakeTimeout;
    const remainingHandshakeTime = () => {
      if (deadline) {
        remainingRequestTime(deadline);
      }
      const remaining = handshakeEnd - monotonicNow();
      if (remaining <= 0) {
        throw new Error('SOCKS proxy connection timed out');
      }

      return Math.ceil(remaining);
    };
    socket = net.connect({ ...agent.socketOptions, host: agent.proxy.host, port: agent.proxy.port });
    signal.addEventListener('abort', abort, { once: true });
    handshakeTimer = setTimeout(() => socket?.destroy(new Error('SOCKS proxy connection timed out')), handshakeTimeout);
    await once(socket, 'connect', { signal });
    signal.throwIfAborted();
    const timeout = remainingHandshakeTime();
    try {
      await SocksClient.createConnection({
        proxy: agent.proxy,
        destination: { host: destination, port: Number(port) },
        command: 'connect',
        timeout,
        existing_socket: socket
      });
    } catch (error) {
      // socks errors carry the full connection options, including credentials.
      // Keep only a fresh error with a sanitized message, never the original
      // error, stack, options, or cause that collection scripts could inspect.
      let message = error instanceof Error ? error.message : 'SOCKS proxy negotiation failed';
      for (const secret of [agent.proxy.userId, agent.proxy.password]) {
        if (secret) {
          message = message.split(secret).join('[redacted]');
        }
      }
      throw new Error(message || 'SOCKS proxy negotiation failed');
    }
    signal.throwIfAborted();
    remainingHandshakeTime();
    clearTimeout(handshakeTimer);

    if (options.secureEndpoint) {
      const { host: tlsHost, port: _port, path: _path, ...tlsOptions } = options;
      const secureContext = tlsOptions.secureContext ?? tls.createSecureContext(tlsOptions);
      signal.throwIfAborted();
      if (deadline) {
        remainingRequestTime(deadline);
      }
      tunnel = tls.connect({
        ...tlsOptions,
        secureContext,
        // Node uses host for certificate identity even without SNI.
        host: tlsHost,
        servername: net.isIP(tlsHost) ? '' : tlsOptions.servername ?? tlsHost,
        socket
      });
      await waitForDestinationTls(tunnel, signal, deadline);
    }
    // Keep ownership through the handoff, including TLS setup.
    request.once('socket', release);
    request.once('close', release);

    return tunnel || socket;
  } catch (error) {
    const failure = classifyProxyConnectionFailure(error, signal, deadline);
    abort();
    release();
    throw failure;
  } finally {
    clearTimeout(handshakeTimer);
  }
};

type ProxyConnectionOptions = {
  keepAlive: boolean;
  ca?: tls.ConnectionOptions['ca'];
  rejectUnauthorized?: boolean;
  servername?: string;
};

type ConnectResponse = Pick<http.IncomingMessage, 'statusCode' | 'statusMessage' | 'headers'>;
const MAX_INTERIM_CONNECT_RESPONSES = 8;

// Node detaches a CONNECT socket at the first response, even a 1xx. Keep
// reading only bounded header blocks until the final status, leaving tunnel
// bytes untouched. 101 is not a valid CONNECT tunnel establishment.
const readFinalConnectResponse = async (
  socket: net.Socket, first: ConnectResponse, initialHead: Buffer, signal: AbortSignal
): Promise<{ response: ConnectResponse; head: Buffer }> => {
  let response = first;
  let head = initialHead;
  for (let interim = 0; response.statusCode >= 100 && response.statusCode < 200; interim++) {
    if (response.statusCode === 101 || interim >= MAX_INTERIM_CONNECT_RESPONSES) {
      throw Object.assign(new Error('Invalid interim proxy CONNECT response'), { code: 'EPROXYCONNECT' });
    }
    const block = await new Promise<Buffer>((resolve, reject) => {
      // The first detached chunk can contain tunnel bytes beyond the header limit.
      const existingEnd = head.indexOf('\r\n\r\n');
      if (existingEnd >= 0 && existingEnd + 4 <= http.maxHeaderSize) {
        resolve(head);

        return;
      }
      if (head.length >= http.maxHeaderSize) {
        reject(Object.assign(new Error('Oversized proxy CONNECT response headers'), { code: 'HPE_HEADER_OVERFLOW' }));

        return;
      }
      const buffered = Buffer.allocUnsafe(http.maxHeaderSize);
      head.copy(buffered);
      let length = head.length;
      let searchFrom = 0;
      const cleanup = () => {
        socket.off('readable', read);
        socket.off('error', fail);
        socket.off('end', closed);
        socket.off('close', closed);
        signal.removeEventListener('abort', aborted);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const closed = () => fail(new Error('Proxy closed before final CONNECT response'));
      const aborted = () => fail(signal.reason instanceof Error ? signal.reason : new Error('Proxy CONNECT aborted'));
      const read = () => {
        while (true) {
          const end = buffered.subarray(0, length).indexOf('\r\n\r\n', searchFrom);
          if (end >= 0 && end + 4 <= http.maxHeaderSize) {
            cleanup();
            resolve(buffered.subarray(0, length));

            return;
          }
          if (length >= http.maxHeaderSize) {
            fail(Object.assign(new Error('Oversized proxy CONNECT response headers'), { code: 'HPE_HEADER_OVERFLOW' }));

            return;
          }
          const available = Math.min(socket.readableLength, http.maxHeaderSize - length);
          const chunk = available ? socket.read(available) as Buffer | null : null;
          if (!chunk) {
            if (socket.destroyed || socket.readableEnded) {
              closed();
            }

            return;
          }
          searchFrom = Math.max(0, length - 3);
          chunk.copy(buffered, length);
          length += chunk.length;
        }
      };
      socket.on('readable', read);
      socket.once('error', fail);
      socket.once('end', closed);
      socket.once('close', closed);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) {
        aborted();
      } else {
        read();
      }
    });
    const end = block.indexOf('\r\n\r\n');
    const lines = block.subarray(0, end).toString('latin1').split('\r\n');
    const status = /^HTTP\/1\.[01] ([1-5]\d\d)(?: ([\t\x20-\x7e\x80-\xff]*))?$/.exec(lines.shift() || '');
    if (!status) {
      throw Object.assign(new Error('Invalid proxy CONNECT status'), { code: 'EPROXYCONNECT' });
    }
    const headers: http.IncomingHttpHeaders = Object.create(null);
    for (const line of lines) {
      const separator = line.indexOf(':');
      if (separator <= 0) {
        throw Object.assign(new Error('Invalid proxy CONNECT header'), { code: 'EPROXYCONNECT' });
      }
      const name = line.slice(0, separator);
      const value = line.slice(separator + 1).trim();
      try {
        http.validateHeaderName(name);
        http.validateHeaderValue(name, value);
      } catch {
        throw Object.assign(new Error('Invalid proxy CONNECT header'), { code: 'EPROXYCONNECT' });
      }
      const key = name.toLowerCase();
      if (key === 'set-cookie') {
        (headers[key] ??= []).push(value);
      } else {
        headers[key] = headers[key] === undefined ? value : String(headers[key]) + ', ' + value;
      }
    }
    response = { statusCode: Number(status[1]), statusMessage: status[2] || '', headers };
    head = block.subarray(end + 4);
  }

  return { response, head };
};

/**
 * Use Node's bounded HTTP parser for CONNECT instead of the shared agent's
 * unbounded prefix buffer. Keep the routing agent's pool and proxy-header
 * hook. The temporary proxy agent owns only the pre-tunnel connection.
 */
const connectHttpTunnel = async (
  agent: HttpsProxyAgent<string>,
  proxy: URL,
  proxyOptions: ProxyConnectionOptions,
  request: http.ClientRequest,
  options: Parameters<HttpsProxyAgent<string>['connect']>[1],
  signal: AbortSignal, deadline?: RequestDeadline
): Promise<net.Socket> => {
  signal.throwIfAborted();
  const { host, port } = options;
  if (!host) {
    throw new TypeError('No host defined');
  }
  const authority = (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + port;
  const headers = { ...(typeof agent.proxyHeaders === 'function' ? agent.proxyHeaders() : agent.proxyHeaders) };
  headers.Host = authority;
  headers['Proxy-Connection'] ??= proxyOptions.keepAlive ? 'Keep-Alive' : 'close';
  // Never copy destination TLS credentials or request headers to the proxy.
  const proxyAgent = proxy.protocol === 'https:'
    ? new https.Agent({ ...proxyOptions, secureContext: tls.createSecureContext({ ca: proxyOptions.ca }),
        servername: net.isIP(proxy.hostname.replace(/^\[|\]$/g, '')) ? '' : proxy.hostname, ALPNProtocols: ['http/1.1'] })
    : new http.Agent({ keepAlive: proxyOptions.keepAlive });
  let connectRequest: http.ClientRequest | undefined;
  let proxySocket: net.Socket | undefined;
  let handoff: net.Socket | undefined;
  const abort = () => {
    connectRequest?.destroy();
    handoff?.destroy();
    proxySocket?.destroy();
  };
  const release = () => {
    signal.removeEventListener('abort', abort);
    request.off('socket', release);
    request.off('close', release);
  };

  try {
    const initial = await new Promise<{
      response: http.IncomingMessage; socket: net.Socket; head: Buffer;
    }>((resolve, reject) => {
      signal.throwIfAborted();
      if (deadline) {
        remainingRequestTime(deadline);
      }
      // Direct construction preserves the explicit route even in VS Code.
      connectRequest = new http.ClientRequest({
        protocol: proxy.protocol,
        hostname: proxy.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
        method: 'CONNECT',
        path: authority,
        headers,
        agent: proxyAgent,
        maxHeaderSize: http.maxHeaderSize
      });
      connectRequest.once('error', reject);
      connectRequest.once('close', () => reject(new Error('Proxy connection closed before CONNECT response')));
      connectRequest.once('connect', (response, stream, head) => {
        const socket = stream as net.Socket;
        proxySocket = socket;
        socket.pause();
        resolve({ response, socket, head });
      });
      connectRequest.once('response', (response) => {
        response.destroy();
        reject(new Error('Unexpected proxy CONNECT response'));
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        abort();
      } else {
        connectRequest.end();
      }
    });
    const { socket } = initial;
    const { response, head } = await readFinalConnectResponse(socket, initial.response, initial.head, signal);
    signal.throwIfAborted();
    const connect = { statusCode: response.statusCode, statusText: response.statusMessage, headers: response.headers };
    request.emit('proxyConnect', connect);
    agent.emit('proxyConnect', connect, request);
    signal.throwIfAborted();
    if (deadline) {
      remainingRequestTime(deadline);
    }

    if (response.statusCode >= 200 && response.statusCode < 300) {
      if (head.length) {
        socket.unshift(head);
      }
      if (options.secureEndpoint) {
        const { host: destination, port: _port, path: _path, ...tlsOptions } = options;
        const tunnel = tls.connect({
          ...tlsOptions,
          host: destination,
          servername: net.isIP(destination) ? '' : tlsOptions.servername ?? destination,
          socket
        });
        handoff = tunnel;
        await waitForDestinationTls(tunnel, signal, deadline);
      } else {
        handoff = socket;
      }
      request.once('socket', (assigned: net.Socket) => assigned.resume());
    } else {
      // CONNECT responses belong to the proxy, not the destination. Never
      // replay their cookies, redirects or body through the destination adapter.
      throw Object.assign(new Error(`Proxy CONNECT rejected (HTTP ${response.statusCode})`), {
        code: 'EPROXYCONNECT', status: response.statusCode
      });
    }
    signal.throwIfAborted();
    if (deadline) {
      remainingRequestTime(deadline);
    }
    request.once('socket', release);
    request.once('close', release);

    return handoff;
  } catch (error) {
    const failure = classifyProxyConnectionFailure(error, signal, deadline);
    abort();
    release();
    if (failure !== error || signal.aborted) {
      throw failure;
    }
    // Native parser errors include rawPacket; do not expose proxy response
    // bytes through an error object's properties.
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code?.startsWith('HPE_')) {
      throw Object.assign(new Error('Invalid or oversized proxy CONNECT response headers'), { code });
    }
    throw error;
  } finally {
    // Node detaches CONNECT sockets from this agent before the connect event.
    proxyAgent.destroy();
  }
};

// Only agents configured here observe the request-scoped connection signal.
const cancellableAgents = new WeakSet<http.Agent>();
export const supportsProxyCancellation = (agent: http.RequestOptions['agent']): boolean =>
  typeof agent === 'object' && agent !== null && cancellableAgents.has(agent);

export const enablePendingProxyCancellation = (
  agent: HttpProxyAgent<string> | HttpsProxyAgent<string> | SocksProxyAgent,
  proxy: URL,
  proxyOptions: ProxyConnectionOptions
): void => {
  cancellableAgents.add(agent);
  // The shared agent keeps the pool; only its connection attempts get independent signals.
  if (agent instanceof SocksProxyAgent) {
    agent.connect = (request, options) => {
      const pending = pendingProxyConnections.get(request);
      pending?.signal.throwIfAborted();
      pending?.onStart();

      return connectSocks(agent, request, options, pending?.signal || new AbortController().signal, pending?.deadline);
    };
  } else if (agent instanceof HttpsProxyAgent) {
    agent.connect = async (request, options) => {
      const pending = pendingProxyConnections.get(request);
      const signal = pending?.signal;
      signal?.throwIfAborted();
      pending?.onStart();
      // Bind verification to the destination IP without setting IP-based SNI.
      const destination = options.host;
      let destinationOptions = options;
      try {
        if (options.secureEndpoint && !options.secureContext) {
          destinationOptions = { ...options, secureContext: tls.createSecureContext(options) };
        }
      } catch (error) {
        throw classifyProxyConnectionFailure(error, signal, pending?.deadline);
      }
      const verify = destinationOptions.secureEndpoint && destination && net.isIP(destination)
        ? { ...destinationOptions, servername: '', checkServerIdentity: (_host: string, cert: tls.PeerCertificate) =>
            (destinationOptions.checkServerIdentity || tls.checkServerIdentity)(destination, cert) }
        : destinationOptions;

      return connectHttpTunnel(agent, proxy, proxyOptions, request, verify, signal || new AbortController().signal, pending?.deadline);
    };
  } else {
    // HttpProxyAgent.addRequest already sets the absolute request-target and
    // proxy headers synchronously, before Node buffers any request bytes.
    // Its connect() rewrites and debug-logs that buffer, including auth and
    // potentially request body bytes. Only open the socket here instead.
    agent.connect = async (request) => {
      const pending = pendingProxyConnections.get(request);
      const signal = pending?.signal;
      signal?.throwIfAborted();
      pending?.onStart();
      const secureProxy = proxy.protocol === 'https:';
      let secureContext: tls.SecureContext | undefined;
      try {
        secureContext = secureProxy ? tls.createSecureContext({ ca: proxyOptions.ca }) : undefined;
      } catch (error) {
        throw classifyProxyConnectionFailure(error, signal, pending?.deadline);
      }
      signal?.throwIfAborted();
      // TLS cancellation is handled by the abortable event wait below; it
      // destroys the socket in the catch path without relying on TLS signal options.
      if (pending?.deadline) {
        remainingRequestTime(pending.deadline);
      }
      const socket = secureProxy
        ? tls.connect({ ...agent.connectOpts, secureContext })
        : net.connect({ ...agent.connectOpts, signal });
      try {
        await once(socket, secureProxy ? 'secureConnect' : 'connect', { signal });
        signal?.throwIfAborted();
        if (pending?.deadline) {
          remainingRequestTime(pending.deadline);
        }

        return socket;
      } catch (error) {
        const failure = classifyProxyConnectionFailure(error, signal, pending?.deadline);
        socket.destroy();
        throw failure;
      }
    };
  }
};
