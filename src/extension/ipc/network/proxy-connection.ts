import http from 'http';
import net from 'net';
import tls from 'tls';
import dns from 'dns';
import { once } from 'events';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { SocksClient } from 'socks';
import { pendingProxyConnections, monotonicNow, waitForProxyResolution } from './request-lifecycle';

// Preserve the SOCKS library's default connect/handshake timeout when the
// request has no shorter deadline. TCP setup is included in this budget.
const DEFAULT_SOCKS_TIMEOUT = 30_000;

/** Own the SOCKS socket until handoff so abort can close it before ClientRequest owns it.
 * The library still implements SOCKS4/4a/5/5h negotiation and authentication. */
const connectSocks = async (
  agent: SocksProxyAgent,
  request: http.ClientRequest,
  options: Parameters<SocksProxyAgent['connect']>[1],
  signal: AbortSignal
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
      }), signal)
      : host;
    signal.throwIfAborted();

    const handshakeTimeout = agent.timeout || DEFAULT_SOCKS_TIMEOUT;
    const handshakeStart = monotonicNow();
    socket = net.connect({ ...agent.socketOptions, host: agent.proxy.host, port: agent.proxy.port });
    signal.addEventListener('abort', abort, { once: true });
    handshakeTimer = setTimeout(() => socket?.destroy(new Error('SOCKS proxy connection timed out')), handshakeTimeout);
    await once(socket, 'connect', { signal });
    signal.throwIfAborted();
    try {
      await SocksClient.createConnection({
        proxy: agent.proxy,
        destination: { host: destination, port: Number(port) },
        command: 'connect',
        timeout: Math.max(1, handshakeTimeout - (monotonicNow() - handshakeStart)),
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

    if (options.secureEndpoint) {
      const { host: tlsHost, port: _port, path: _path, ...tlsOptions } = options;
      tunnel = tls.connect({
        ...tlsOptions,
        // Node uses host for certificate identity even without SNI.
        host: tlsHost,
        servername: net.isIP(tlsHost) ? '' : tlsOptions.servername ?? tlsHost,
        socket
      });
      // If TLS fails before assignment, close the underlying SOCKS connection too.
      tunnel.once('error', () => socket?.destroy());
    }
    // Transfer ownership only when the request receives the socket, not at handshake completion.
    request.once('socket', release);
    request.once('close', release);

    return tunnel || socket;
  } catch (error) {
    abort();
    release();
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(handshakeTimer);
  }
};

export const enablePendingProxyCancellation = (
  agent: HttpProxyAgent<string> | HttpsProxyAgent<string> | SocksProxyAgent,
  proxy: URL,
  proxyOptions: { keepAlive: boolean; ca?: tls.ConnectionOptions['ca']; rejectUnauthorized?: boolean; servername?: string }
): void => {
  // The shared agent keeps the pool; only its connection attempts get independent signals.
  if (agent instanceof SocksProxyAgent) {
    agent.connect = (request, options) => {
      const pending = pendingProxyConnections.get(request);
      pending?.signal.throwIfAborted();
      pending?.onStart();

      return connectSocks(agent, request, options, pending?.signal || new AbortController().signal);
    };
  } else if (agent instanceof HttpsProxyAgent) {
    const connect = agent.connect.bind(agent);
    agent.connect = async (request, options) => {
      const pending = pendingProxyConnections.get(request);
      const signal = pending?.signal;
      signal?.throwIfAborted();
      pending?.onStart();
      // https-proxy-agent strips host during the CONNECT TLS upgrade.
      // Bind verification to the destination IP without setting IP-based SNI.
      const destination = options.host;
      const destinationOptions = options.secureEndpoint && !options.secureContext
        ? { ...options, secureContext: tls.createSecureContext(options) }
        : options;
      const verify = destinationOptions.secureEndpoint && destination && net.isIP(destination)
        ? { ...destinationOptions, servername: '', checkServerIdentity: (_host: string, cert: tls.PeerCertificate) =>
            (destinationOptions.checkServerIdentity || tls.checkServerIdentity)(destination, cert) }
        : destinationOptions;
      if (!signal) {
        return connect(request, verify);
      }
      const attempt = new HttpsProxyAgent(proxy, { ...proxyOptions, signal });
      attempt.proxyHeaders = agent.proxyHeaders;
      attempt.on('proxyConnect', (response, req) => agent.emit('proxyConnect', response, req));
      try {
        const socket = await attempt.connect(request, verify);
        if (signal.aborted) {
          socket.destroy();
        }
        signal.throwIfAborted();

        return socket;
      } catch (error) {
        throw signal.aborted ? signal.reason : error;
      }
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
      // TLS cancellation is handled by the abortable event wait below; it
      // destroys the socket in the catch path without relying on TLS signal options.
      const socket = secureProxy
        ? tls.connect(agent.connectOpts)
        : net.connect({ ...agent.connectOpts, signal });
      try {
        await once(socket, secureProxy ? 'secureConnect' : 'connect', { signal });
        signal?.throwIfAborted();

        return socket;
      } catch (error) {
        socket.destroy();
        throw signal?.aborted ? signal.reason : error;
      }
    };
  }
};
