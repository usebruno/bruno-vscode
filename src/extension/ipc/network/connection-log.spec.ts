import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { EventEmitter, once } from 'events';
import http from 'http';
import https from 'https';
import net from 'net';
import type { ClientRequest } from 'http';
import type { NetworkLogEntry } from '@bruno-types';
import { AxiosError } from 'axios';
import { createConnectionLoggingTransport, logConnection, logRequestHeaders } from './connection-log';
import { createRequestDeadline } from './request-lifecycle';
import { createRequestAgent } from './proxy-utils';
import { proxyTestTls } from './proxy-test-tls.fixture';

const PROXY_MODE_MESSAGE = 'Proxy mode: off';

const createRecorder = () => {
  const entries: Array<{ type: NetworkLogEntry['type']; message: string }> = [];
  return {
    entries,
    log: (type: NetworkLogEntry['type'], message: string) => entries.push({ type, message }),
    messages: () => entries.map((entry) => entry.message)
  };
};

const createClientRequest = (headers: Record<string, string> = {}, overrides: Record<string, unknown> = {}) =>
  Object.assign(new EventEmitter(), {
    shouldKeepAlive: true,
    getRawHeaderNames: () => Object.keys(headers),
    getHeader: (name: string) => headers[name],
    ...overrides
  }) as unknown as ClientRequest;

const createConnectingSocket = (overrides: Record<string, unknown> = {}) =>
  Object.assign(new EventEmitter(), {
    connecting: true,
    remoteAddress: undefined as string | undefined,
    remotePort: undefined as number | undefined,
    ...overrides
  });

describe('logConnection', () => {
  it('logs the TLS parameters offered and the connection attempt', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'catfact.ninja', port: 443, isHttps: true }, {
      log: recorder.log,
      proxyModeMessage: PROXY_MODE_MESSAGE,
      tlsOptions: { rejectUnauthorized: false },
      caCertificatesCount: { root: 2, system: 1 }
    });

    const socket = createConnectingSocket();
    request.emit('socket', socket);
    socket.emit('lookup', null, '172.67.188.187', 4, 'catfact.ninja');
    socket.remoteAddress = '172.67.188.187';
    socket.remotePort = 443;
    socket.emit('connect');

    expect(recorder.messages()).toEqual([
      'SSL validation: disabled',
      'ALPN: offers h2, http/1.1',
      'CA Certificates: 2 root, 1 system, 0 extra, 0 custom',
      'Trying catfact.ninja:443...',
      'DNS lookup: catfact.ninja -> 172.67.188.187',
      'Connected to catfact.ninja (172.67.188.187) port 443'
    ]);
  });

  it('logs the negotiated TLS session and the server certificate', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'catfact.ninja', port: 443, isHttps: true }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });

    const socket = createConnectingSocket({
      authorized: true,
      alpnProtocol: false,
      getProtocol: () => 'TLSv1.3',
      getCipher: () => ({ name: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1/SSLv3' }),
      getPeerCertificate: () => ({
        subject: { CN: 'catfact.ninja' },
        issuer: { C: 'US', O: 'Google Trust Services', CN: 'WE1' },
        valid_from: 'Jul 16 18:35:13 2026 GMT',
        valid_to: 'Oct 14 19:33:44 2026 GMT',
        subjectaltname: 'DNS:catfact.ninja, DNS:*.catfact.ninja'
      })
    });
    request.emit('socket', socket);
    socket.emit('secureConnect');

    expect(recorder.messages()).toEqual([
      'SSL validation: enabled',
      'ALPN: offers h2, http/1.1',
      'CA Certificates: 0 root, 0 system, 0 extra, 0 custom',
      'Trying catfact.ninja:443...',
      'SSL connection using TLSv1.3 / TLS_AES_128_GCM_SHA256 (TLSv1/SSLv3)',
      'ALPN: server accepted None',
      'Server certificate:',
      ' subject: CN=catfact.ninja',
      ' start date: Jul 16 18:35:13 2026 GMT',
      ' expire date: Oct 14 19:33:44 2026 GMT',
      ' subjectAltName: DNS:catfact.ninja, DNS:*.catfact.ninja',
      ' issuer: C=US, O=Google Trust Services, CN=WE1',
      'SSL certificate verify ok.'
    ]);
    expect(recorder.entries.filter((entry) => entry.type === 'tls')).toHaveLength(11);
  });

  it('reports a certificate that failed verification as skipped', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'self.signed', port: 443, isHttps: true }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, tlsOptions: { rejectUnauthorized: false } });

    const socket = createConnectingSocket({
      authorized: false,
      getProtocol: () => 'TLSv1.2',
      getCipher: () => undefined,
      getPeerCertificate: () => ({ subject: { CN: 'self.signed' } })
    });
    request.emit('socket', socket);
    socket.emit('secureConnect');

    expect(recorder.messages()).toContain('SSL connection using TLSv1.2 / Unknown cipher');
    expect(recorder.messages()).toContain('SSL certificate verification skipped (rejectUnauthorized: false).');
  });

  it('logs TLS diagnostics for a fresh tunnel and cleans up its listeners', () => {
    const recorder = createRecorder();
    const request = createClientRequest({}, { reusedSocket: false });
    const socket = createConnectingSocket({
      connecting: false,
      encrypted: true,
      remoteAddress: '127.0.0.1',
      remotePort: 8080,
      authorized: false,
      getProtocol: () => 'TLSv1.3',
      getCipher: () => ({ name: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' }),
      getPeerCertificate: () => ({ subject: { CN: 'api.example.com' } })
    });
    logConnection(request, { host: 'proxy.local', port: 8080, isHttps: true }, {
      log: recorder.log, proxyModeMessage: 'Proxy mode: on', useExplicitAgent: true, proxyEndpoint: { host: 'proxy.local', port: 8080 }
    });
    request.emit('socket', socket);
    expect(recorder.messages().slice(0, 2)).toEqual([
      'SSL validation: enabled',
      'Connected to proxy.local (127.0.0.1) port 8080'
    ]);
    // For explicit routes, Trying is emitted by the agent before socket assignment.
    expect(recorder.messages()).not.toContain('Trying proxy.local:8080...');
    expect(recorder.messages().some((message) => message.startsWith('ALPN: offers'))).toBe(false);
    expect(recorder.messages()).toContain('CA Certificates: 0 root, 0 system, 0 extra, 0 custom');
    expect(socket.listenerCount('secureConnect')).toBe(1);
    socket.emit('secureConnect');
    expect(recorder.messages()).toContain(' subject: CN=api.example.com');
    request.emit('close');
    expect(socket.listenerCount('secureConnect')).toBe(0);
    expect(socket.listenerCount('error')).toBe(0);
  });

  it('does not log a late TLS handshake after the tunnel request closes', () => {
    const recorder = createRecorder();
    const request = createClientRequest({}, { reusedSocket: false });
    const socket = createConnectingSocket({
      connecting: false, encrypted: true, authorized: false,
      remoteAddress: '127.0.0.1', remotePort: 8080,
      getProtocol: () => 'TLSv1.3',
      getPeerCertificate: () => ({ subject: { CN: 'api.example.com' } })
    });
    logConnection(request, { host: 'proxy.local', port: 8080, isHttps: true }, {
      log: recorder.log, proxyModeMessage: 'Proxy mode: on', useExplicitAgent: true, proxyEndpoint: { host: 'proxy.local', port: 8080 }
    });
    request.emit('socket', socket);
    expect(socket.listenerCount('secureConnect')).toBe(1);
    const beforeClose = recorder.messages();
    request.emit('close');
    expect(socket.listenerCount('secureConnect')).toBe(0);
    expect(socket.listenerCount('error')).toBe(0);
    socket.emit('secureConnect');
    expect(recorder.messages()).toEqual(beforeClose);
  });

  it('logs a tunnel that completed its TLS handshake before socket assignment', () => {
    const recorder = createRecorder();
    const request = createClientRequest({}, { reusedSocket: false });
    const socket = createConnectingSocket({
      connecting: false, encrypted: true, authorized: true,
      getProtocol: () => 'TLSv1.3',
      getCipher: () => ({ name: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' }),
      getPeerCertificate: () => ({ subject: { CN: 'api.example.com' } })
    });
    logConnection(request, { host: 'proxy.local', port: 8080, isHttps: true }, {
      log: recorder.log, proxyModeMessage: 'Proxy mode: on', useExplicitAgent: true, proxyEndpoint: { host: 'proxy.local', port: 8080 }
    });
    request.emit('socket', socket);
    expect(recorder.messages()).toContain('SSL certificate verify ok.');
    request.emit('close');
  });

  it('logs only the connection for a plain http request', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: '127.0.0.1', port: 8081, isHttps: false }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });

    const socket = createConnectingSocket({ remoteAddress: '127.0.0.1', remotePort: 8081 });
    request.emit('socket', socket);
    socket.emit('connect');

    expect(recorder.messages()).toEqual([
      'Trying 127.0.0.1:8081...',
      'Connected to 127.0.0.1 (127.0.0.1) port 8081'
    ]);
  });

  it('stays quiet when the socket comes from the pool', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'catfact.ninja', port: 443, isHttps: false }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });

    request.emit('socket', Object.assign(new EventEmitter(), { connecting: false }));

    expect(recorder.messages()).toEqual([]);
  });

  it('does not log a fresh connection when the transport reuses an HTTP or HTTPS proxy socket', () => {
    for (const protocol of ['http:', 'https:']) {
      const recorder = createRecorder();
      const request = createClientRequest();
      const socket = createConnectingSocket({
        connecting: false, encrypted: protocol === 'https:',
        remoteAddress: '127.0.0.1', remotePort: 8080
      });
      const requestSpy = vi.spyOn(protocol === 'https:' ? https : http, 'request').mockReturnValue(request);
      try {
        const transport = createConnectionLoggingTransport({
          log: recorder.log, proxyModeMessage: 'Proxy mode: on',
          proxyEndpoint: { host: 'proxy.local', port: 8080 }
        });
        transport.request({ protocol, host: 'api.example.com', path: '/x' });
        // Reuse is decided by the agent, not at transport creation.
        request.reusedSocket = true;
        request.emit('socket', socket);
        expect(recorder.messages().filter((message) => /^(Trying |Connected to |ALPN:|CA Certificates:|SSL connection)/.test(message))).toEqual([]);
        expect(socket.listenerCount('secureConnect')).toBe(0);
        expect(socket.listenerCount('error')).toBe(0);
      } finally {
        requestSpy.mockRestore();
      }
    }
  });

  it('reports negotiated TLS for a real explicit HTTPS forward proxy', async () => {
    const recorder = createRecorder();
    const proxy = https.createServer(proxyTestTls, (req, res) => {
      req.resume();
      res.end('ok');
    });
    const sockets = new Set<net.Socket>();
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    let agent: http.Agent | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const port = (proxy.address() as { port: number }).port;
      agent = createRequestAgent(new URL('http://api.example.com/x'),
        new URL('https://127.0.0.1:' + port), { rejectUnauthorized: false });
      const hostRequest = vi.spyOn(http, 'request');
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        const transport = createConnectionLoggingTransport({
          log: recorder.log, proxyModeMessage: 'Proxy mode: on', useExplicitAgent: true,
          tlsOptions: { rejectUnauthorized: false },
          proxyEndpoint: { host: '127.0.0.1', port, secure: true },
          forwardProxyOrigin: 'http://api.example.com'
        });
        await new Promise<void>((resolve, reject) => {
          const request = transport.request({ protocol: 'http:', host: 'api.example.com', path: '/x', agent }, (response) => {
            response.on('error', reject);
            response.on('end', resolve);
            response.resume();
          });
          request.on('error', reject);
          watchdog = setTimeout(() => {
            const error = new Error('HTTPS proxy request did not settle');
            reject(error);
            request.destroy(error);
          }, 2000);
          request.end();
        });
        expect(hostRequest).not.toHaveBeenCalled();
        expect(recorder.messages()).toContain('TLS peer: HTTPS proxy');
        expect(recorder.messages()).toContain('Trying 127.0.0.1:' + port + '...');
        expect(recorder.messages().some((message) => message.startsWith('ALPN: offers'))).toBe(false);
        expect(recorder.messages()).toContain('ALPN: server accepted None');
        expect(recorder.messages()).toContain('SSL validation: disabled');
        expect(recorder.messages().some((message) => /^SSL connection using TLS/.test(message))).toBe(true);
      } finally {
        clearTimeout(watchdog);
        hostRequest.mockRestore();
      }
    } finally {
      agent?.destroy();
      proxy.closeAllConnections?.();
      const closed = new Promise<void>((resolve) => proxy.close(() => resolve()));
      for (const socket of sockets) {
        socket.destroy();
      }
      await closed;
    }
  });

  it('logs a fresh, already-connected HTTP proxy socket exactly once', () => {
    const recorder = createRecorder();
    const request = createClientRequest({}, { reusedSocket: false });
    const requestSpy = vi.spyOn(http, 'request').mockReturnValue(request);
    try {
      const transport = createConnectionLoggingTransport({
        log: recorder.log, proxyModeMessage: 'Proxy mode: on',
        proxyEndpoint: { host: 'proxy.local', port: 8080 }
      });
      transport.request({ protocol: 'http:', host: 'api.example.com', path: '/x' });
      request.emit('socket', createConnectingSocket({
        connecting: false, remoteAddress: '127.0.0.1', remotePort: 8080
      }));
      expect(recorder.messages().filter((message) => /^(Trying |Connected to )/.test(message))).toEqual([
        'Trying proxy.local:8080...',
        'Connected to proxy.local (127.0.0.1) port 8080'
      ]);
    } finally {
      requestSpy.mockRestore();
    }
  });

  it('sends over the module the request options ask for, not the one the URL implies', () => {
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({ log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });
    const httpSpy = vi.spyOn(http, 'request').mockReturnValue(createClientRequest());
    const httpsSpy = vi.spyOn(https, 'request').mockReturnValue(createClientRequest());

    try {
      // What axios passes for an https request through an http proxy.
      transport.request({ protocol: 'http:', host: 'proxy.local', port: 8080, path: 'https://api.example.com/x' });
      expect(httpSpy).toHaveBeenCalledTimes(1);
      expect(httpsSpy).not.toHaveBeenCalled();
      expect(recorder.messages()).not.toContain('SSL validation: enabled');

      transport.request({ protocol: 'https:', host: 'api.example.com', port: 443, path: '/x' });
      expect(httpsSpy).toHaveBeenCalledTimes(1);
      expect(recorder.messages()).toContain('SSL validation: enabled');
    } finally {
      httpSpy.mockRestore();
      httpsSpy.mockRestore();
    }
  });

  it('stops logging once the request is over, so a kept-alive socket cannot write to it later', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'catfact.ninja', port: 443, isHttps: false }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });

    const socket = createConnectingSocket();
    // Without another listener, `emit('error')` would throw.
    socket.on('error', () => undefined);

    request.emit('socket', socket);
    expect(socket.listenerCount('error')).toBe(2);

    request.emit('close');
    socket.emit('error', new Error('connect ECONNRESET'));

    expect(recorder.messages()).toEqual(['Trying catfact.ninja:443...']);
    expect(socket.listenerCount('error')).toBe(1);
  });

  it('aborts a request whose connect phase outlives the timeout', async () => {
    vi.useFakeTimers();
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({ log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 1_000 });
    const stalled = createClientRequest({}, { destroy: vi.fn() }) as unknown as ClientRequest & { destroy: Mock };
    const httpSpy = vi.spyOn(http, 'request').mockReturnValue(stalled);

    try {
      transport.request({ protocol: 'http:', host: 'stalled.invalid', port: 80, path: '/' });
      vi.advanceTimersByTime(1_000);

      expect(stalled.destroy).toHaveBeenCalledTimes(1);
      const error = stalled.destroy.mock.calls[0][0] as AxiosError;
      expect(error.code).toBe(AxiosError.ECONNABORTED);
      expect(error.message).toBe('timeout of 1000ms exceeded');
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not expire a long transport timeout at 1ms', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const recorder = createRecorder();
    const timeout = 2_147_483_647 + 100;
    const transport = createConnectionLoggingTransport({ log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout });
    const stalled = createClientRequest({}, { destroy: vi.fn() }) as unknown as ClientRequest & { destroy: Mock };
    const httpSpy = vi.spyOn(http, 'request').mockReturnValue(stalled);
    try {
      transport.request({ protocol: 'http:', host: 'example.test', path: '/' });
      await vi.advanceTimersByTimeAsync(2_147_483_647);
      expect(stalled.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(stalled.destroy).toHaveBeenCalledTimes(1);
      expect(stalled.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not extend the deadline by time spent constructing the request', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({
      log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 100,
      deadline: createRequestDeadline(100)
    });
    const stalled = createClientRequest({}, { destroy: vi.fn() }) as unknown as ClientRequest & { destroy: Mock };
    const httpSpy = vi.spyOn(http, 'request').mockImplementation((() => {
      vi.advanceTimersByTime(75);

      return stalled;
    }) as never);
    try {
      transport.request({ protocol: 'http:', host: 'example.test', path: '/' });
      vi.advanceTimersByTime(24);
      expect(stalled.destroy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(stalled.destroy).toHaveBeenCalledTimes(1);
      expect(stalled.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('delivers an expired construction budget without arming a timer', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({
      log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 100,
      deadline: createRequestDeadline(100)
    });
    const stalled = createClientRequest({}, { destroy: vi.fn() }) as unknown as ClientRequest & { destroy: Mock };
    const httpSpy = vi.spyOn(http, 'request').mockImplementation((() => {
      vi.advanceTimersByTime(101);

      return stalled;
    }) as never);
    try {
      transport.request({ protocol: 'http:', host: 'example.test', path: '/' });
      expect(stalled.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { reused: false, elapsed: 99 }, { reused: false, elapsed: 100 },
    { reused: true, elapsed: 99 }, { reused: true, elapsed: 100 }, { reused: true, elapsed: 101 }
  ])('checks the proxy socket at handoff (reused=$reused, elapsed=$elapsed)', async ({ reused, elapsed }) => {
    const proxy = http.createServer((_req, res) => res.end('ok'));
    let requests = 0;
    proxy.on('request', () => { requests++; });
    const socketClosed = new Promise<void>((resolve) => {
      proxy.once('connection', (socket) => socket.once('close', () => resolve()));
    });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let agent: http.Agent | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const connect = net.connect;
    const open = vi.spyOn(net, 'connect').mockImplementation(((options: net.NetConnectOpts) => {
      const socket = connect(options);
      if (!reused) {
        socket.prependOnceListener('connect', () => clock.mockReturnValue(elapsed));
      }

      return socket;
    }) as typeof net.connect);
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const target = new URL('http://api.example.test/');
      agent = createRequestAgent(target, new URL('http://127.0.0.1:' + (proxy.address() as net.AddressInfo).port), {});
      let wasReused = false;
      const send = (warmup: boolean) => new Promise<void>((resolve, reject) => {
        const transport = createConnectionLoggingTransport({
          log: createRecorder().log, proxyModeMessage: 'Proxy mode: on', useExplicitAgent: true,
          deadline: warmup ? undefined : createRequestDeadline(100)
        });
        const request = transport.request({ protocol: 'http:', host: target.hostname, path: '/', agent }, (response) => {
          response.once('end', resolve);
          response.resume();
        });
        request.once('error', reject);
        watchdog = setTimeout(() => {
          reject(new Error('Proxy socket handoff stalled'));
          request.destroy();
        }, 2000);
        request.end();
        wasReused = request.reusedSocket;
        if (!warmup && reused) {
          // Advance after construction, before Node's next-tick socket assignment.
          clock.mockReturnValue(elapsed);
        }
      }).finally(() => clearTimeout(watchdog));
      if (reused) {
        await send(true);
        requests = 0;
      }
      const done = send(false);
      if (elapsed < 100) {
        await done;
        expect(requests).toBe(1);
      } else {
        await expect(done).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
        // The client can reject before the server has parsed buffered bytes.
        await Promise.race([socketClosed, new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('Proxy socket did not close')), 2000);
        })]).finally(() => clearTimeout(watchdog));
        expect(requests).toBe(0);
      }
      expect(wasReused).toBe(reused);
    } finally {
      open.mockRestore();
      clock.mockRestore();
      agent?.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('destroys a reused proxy request when construction consumes its deadline', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const recorder = createRecorder();
    const agent = createRequestAgent(new URL('http://example.test/'), new URL('http://proxy.test:8080'), {});
    const stalled = createClientRequest({}, { reusedSocket: true, destroy: vi.fn() });
    const construct = vi.spyOn(http, 'ClientRequest').mockImplementation(function () {
      vi.advanceTimersByTime(101);

      return stalled;
    } as never);
    try {
      const transport = createConnectionLoggingTransport({
        log: recorder.log, proxyModeMessage: 'Proxy mode: on', timeout: 100,
        deadline: createRequestDeadline(100), useExplicitAgent: true
      });
      transport.request({ protocol: 'http:', host: 'example.test', path: '/', agent });
      expect(stalled.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      construct.mockRestore();
      agent.destroy();
      vi.useRealTimers();
    }
  });

  it('uses the configured timeout code and message in the transport timer', async () => {
    vi.useFakeTimers();
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({
      log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 100,
      timeoutPolicy: { timeoutErrorMessage: 'custom timeout', transitional: { clarifyTimeoutError: true } }
    });
    const stalled = createClientRequest({}, { destroy: vi.fn() }) as unknown as ClientRequest & { destroy: Mock };
    const httpSpy = vi.spyOn(http, 'request').mockReturnValue(stalled);
    try {
      transport.request({ protocol: 'http:', host: 'example.test', path: '/' });
      await vi.advanceTimersByTimeAsync(100);
      expect(stalled.destroy).toHaveBeenCalledWith(expect.objectContaining({
        code: AxiosError.ETIMEDOUT, message: 'custom timeout'
      }));
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('rejects late response headers before the timeout callback (upload finished=%s)', (writableFinished) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({ log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 100 });
    const request = createClientRequest({}, { destroy: vi.fn(), writableFinished });
    const response = { destroy: vi.fn() } as unknown as http.IncomingMessage;
    const callback = vi.fn();
    let deliver!: (response: http.IncomingMessage) => void;
    const httpSpy = vi.spyOn(http, 'request').mockImplementation(((_options: unknown, cb: typeof deliver) => {
      deliver = cb;

      return request;
    }) as never);
    try {
      transport.request({ protocol: 'http:', host: 'example.test' }, callback);
      clock.mockReturnValue(101);
      deliver(response);
      expect(request.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      expect(response.destroy).toHaveBeenCalledTimes(1);
      expect(callback).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      httpSpy.mockRestore();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('keeps the deadline until the response body settles (complete=%s)', (complete) => {
    vi.useFakeTimers();
    const recorder = createRecorder();
    const transport = createConnectionLoggingTransport({ log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE, timeout: 1_000 });
    const responded = createClientRequest({}, { destroy: vi.fn(), writableFinished: true });
    const response = new EventEmitter() as unknown as http.IncomingMessage;
    const httpSpy = vi.spyOn(http, 'request').mockImplementation(((_options: unknown, callback: (response: http.IncomingMessage) => void) => {
      setTimeout(() => {
        callback(response);
        if (complete) {
          response.emit('end');
        }
      }, 10);

      return responded;
    }) as never);

    try {
      transport.request({ protocol: 'http:', host: 'slow.invalid', port: 80, path: '/' });
      vi.advanceTimersByTime(999);
      expect(responded.destroy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      if (complete) {
        expect(responded.destroy).not.toHaveBeenCalled();
      } else {
        expect(responded.destroy).toHaveBeenCalledTimes(1);
        expect(responded.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      }
    } finally {
      httpSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs DNS and socket failures', () => {
    const recorder = createRecorder();
    const request = new EventEmitter() as unknown as ClientRequest;

    logConnection(request, { host: 'nope.invalid', port: 443, isHttps: false }, { log: recorder.log, proxyModeMessage: PROXY_MODE_MESSAGE });

    const socket = createConnectingSocket();
    request.emit('socket', socket);
    socket.emit('lookup', new Error('getaddrinfo ENOTFOUND nope.invalid'), undefined, undefined, 'nope.invalid');
    socket.emit('error', new Error('connect ECONNREFUSED'));

    expect(recorder.entries.filter((entry) => entry.type === 'error').map((entry) => entry.message)).toEqual([
      'DNS lookup error for nope.invalid: getaddrinfo ENOTFOUND nope.invalid',
      'Socket error: connect ECONNREFUSED'
    ]);
  });
});

describe('logRequestHeaders', () => {
  it('logs the headers in the order and casing they are written in', () => {
    const recorder = createRecorder();

    logRequestHeaders(createClientRequest({
      'Content-Type': 'application/json',
      'Content-Length': '14',
      Host: 'api.example.com'
    }), recorder.log);

    expect(recorder.entries).toEqual([
      { type: 'requestHeader', message: 'Content-Type: application/json' },
      { type: 'requestHeader', message: 'Content-Length: 14' },
      { type: 'requestHeader', message: 'Host: api.example.com' },
      { type: 'requestHeader', message: 'Connection: keep-alive' }
    ]);
  });

  it('reports the connection Node will ask for when the request does not set one', () => {
    const recorder = createRecorder();

    logRequestHeaders(createClientRequest({}, { shouldKeepAlive: false }), recorder.log);

    expect(recorder.messages()).toEqual(['Connection: close']);
  });

  it('keeps a Connection header the request set itself', () => {
    const recorder = createRecorder();

    logRequestHeaders(createClientRequest({ Connection: 'upgrade' }), recorder.log);

    expect(recorder.messages()).toEqual(['Connection: upgrade']);
  });

  it('masks the proxy credential and leaves the credentials the user set alone', () => {
    const recorder = createRecorder();

    logRequestHeaders(createClientRequest({
      'Proxy-Authorization': 'Basic cHJveHl1c2VyOnN1cDNyczNjcmV0',
      Authorization: 'Bearer user-token',
      Cookie: 'session=abc'
    }), recorder.log);

    expect(recorder.messages()).toEqual([
      `Proxy-Authorization: ${'*'.repeat('Basic cHJveHl1c2VyOnN1cDNyczNjcmV0'.length)}`,
      'Authorization: Bearer user-token',
      'Cookie: session=abc',
      'Connection: keep-alive'
    ]);
  });
});
