import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AxiosAdapter, AxiosError, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import http from 'http';
import https from 'https';
import net from 'net';
import fs from 'fs';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import tls from 'tls';
import { format } from 'util';
import { once } from 'events';
import { proxyTestTls, destinationTestTls } from './proxy-test-tls.fixture';
import type { Readable } from 'stream';
import type { NetworkLogEntry } from '@bruno-types';
import { createAxiosInstance } from './axios-instance';
import { MAX_TIMER_DELAY_MS, readResponseBody, waitForOutgoingRequest, waitForResponseUpload } from './request-lifecycle';
import * as proxyUtils from './proxy-utils';
import { discoverSystemProxy } from './system-proxy-discovery';

vi.mock('./system-proxy-discovery', () => ({
  discoverSystemProxy: vi.fn(async () => ({}))
}));
import { prepareRequest } from './prepare-request';
import { createFormData, releaseFormData } from '../../utils/form-data';
import { setExtensionContext as setPreferencesContext } from '../../store/preferences';
import { addCookieToJar, cookieJar } from '../../utils/cookies';

interface StubResponse {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  data?: unknown;
  httpVersion?: string;
}

/** Stands in for the http adapter, including its non-2xx rejection. */
const createStubAdapter = (responses: StubResponse[]): AxiosAdapter => {
  let call = 0;
  return (config: InternalAxiosRequestConfig) => {
    const stub = responses[Math.min(call++, responses.length - 1)];
    const request = { res: { httpVersion: stub.httpVersion || '1.1' } };
    const response = {
      data: stub.data ?? '',
      status: stub.status ?? 200,
      statusText: stub.statusText ?? 'OK',
      headers: stub.headers ?? {},
      config,
      request
    } as unknown as AxiosResponse;

    if (response.status >= 200 && response.status < 300) {
      return Promise.resolve(response);
    }
    return Promise.reject(
      new AxiosError(`Request failed with status code ${response.status}`, 'ERR_BAD_REQUEST', config, request, response)
    );
  };
};

const messagesOfType = (timeline: NetworkLogEntry[], type: NetworkLogEntry['type']): string[] =>
  timeline.filter((entry) => entry.type === type).map((entry) => entry.message as string);

const typesOf = (timeline: NetworkLogEntry[]): string[] => timeline.map((entry) => entry.type);

describe('axios-instance network log', () => {
  it('logs the request and the response like the desktop app', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/breeds',
      method: 'get',
      adapter: createStubAdapter([{ headers: { 'content-type': 'application/json' } }])
    });

    // A stub adapter never builds a request, so the request headers are logged only against a real one.
    expect(typesOf(timeline)).toEqual([
      'separator',
      'info',
      'info',
      'request',
      'response',
      'responseHeader',
      'responseHeader',
      'info'
    ]);
    expect(messagesOfType(timeline, 'request')).toEqual(['GET https://api.example.com/breeds']);
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/1.1 200 OK']);
    expect(messagesOfType(timeline, 'responseHeader')).toEqual([
      'content-type: application/json',
      expect.stringMatching(/^request-duration: \d+$/)
    ]);

    const infoMessages = messagesOfType(timeline, 'info');
    expect(infoMessages[0]).toBe('Preparing request to https://api.example.com/breeds');
    expect(infoMessages[1]).toMatch(/^Current time is \d{4}-\d{2}-\d{2}T/);
    expect(infoMessages[2]).toMatch(/^Request completed in \d+ ms$/);
  });

  it('logs the request body', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/cats',
      method: 'post',
      data: '{"name":"tom"}',
      headers: { 'content-type': 'application/json' },
      adapter: createStubAdapter([{ status: 201, statusText: 'Created' }])
    });

    expect(messagesOfType(timeline, 'requestData')).toEqual(['{"name":"tom"}']);
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/1.1 201 Created']);
  });

  it('redacts a file body instead of logging the whole file', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/upload',
      method: 'post',
      data: Buffer.from('binary-file-contents'),
      adapter: createStubAdapter([{}])
    });

    expect(messagesOfType(timeline, 'requestData')).toEqual(['<request body redacted>']);
  });

  it('reports HTTP/2 multiplexing', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/breeds',
      method: 'get',
      adapter: createStubAdapter([{ httpVersion: '2.0' }])
    });

    expect(messagesOfType(timeline, 'info')).toContain('Using HTTP/2, server supports multiplexing');
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/2.0 200 OK']);
  });

  it('logs the status line and headers of an error response', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await expect(instance.request({
      url: 'https://api.example.com/missing',
      method: 'get',
      adapter: createStubAdapter([{ status: 404, statusText: 'Not Found', headers: { 'content-length': '9' } }])
    })).rejects.toThrow();

    expect(messagesOfType(timeline, 'error')).toEqual(['there was an error executing the request!']);
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/1.1 404 Not Found']);
    expect(messagesOfType(timeline, 'responseHeader')).toEqual([
      'content-length: 9',
      expect.stringMatching(/^request-duration: \d+$/)
    ]);
  });

  it('logs the cause of a request that never got a response', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await expect(instance.request({
      url: 'https://api.example.com/breeds',
      method: 'get',
      adapter: () => Promise.reject(Object.assign(new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'), {
        cause: new Error('connect ECONNREFUSED 127.0.0.1:443')
      }))
    })).rejects.toThrow();

    const errors = messagesOfType(timeline, 'error');
    expect(errors[0]).toBe('there was an error executing the request!');
    expect(errors[1]).toContain('connect ECONNREFUSED');
    expect(messagesOfType(timeline, 'response')).toEqual([]);
  });

  it('logs every hop of a redirect chain', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/old',
      method: 'post',
      data: '{"name":"tom"}',
      adapter: createStubAdapter([
        { status: 301, statusText: 'Moved Permanently', headers: { location: '/new' } },
        { status: 200 }
      ])
    });

    expect(typesOf(timeline).filter((type) => type === 'separator')).toHaveLength(2);
    expect(messagesOfType(timeline, 'request')).toEqual([
      'POST https://api.example.com/old',
      'GET https://api.example.com/new'
    ]);
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/1.1 301 Moved Permanently', 'HTTP/1.1 200 OK']);
    expect(messagesOfType(timeline, 'info')).toContain('Resolving relative redirect URL: /new → https://api.example.com/new');
    expect(messagesOfType(timeline, 'info')).toContain(
      'Changed method from POST to GET for 301 redirect and removed request body'
    );
    expect(messagesOfType(timeline, 'responseHeader').filter((header) => header.startsWith('request-duration: '))).toHaveLength(2);
  });

  it('releases an unfinished redirect response without waiting for its deadline', async () => {
    const sockets = new Set<net.Socket>();
    let closed!: () => void;
    const redirectClosed = new Promise<void>((resolve) => { closed = resolve; });
    const local = http.createServer((req, res) => {
      if (req.url === '/start') {
        req.socket.once('close', closed);
        res.writeHead(302, { Location: '/next', 'Content-Length': 100 });
        res.write('partial');
      } else {
        res.end('ok');
      }
    });
    local.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline, proxyMode: 'off' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const response = await instance.get('http://127.0.0.1:' + (local.address() as net.AddressInfo).port + '/start', { timeout: 5000 });
      expect((await readResponseBody(response.data, response.request)).toString()).toBe('ok');
      await Promise.race([redirectClosed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Discarded redirect socket remained open')), 2000);
      })]);
      expect(timeline.some((entry) => entry.type === 'error' && /timeout/i.test(entry.message || ''))).toBe(false);
    } finally {
      clearTimeout(timer);
      instance.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (local.listening) await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  }, 8000);

  it('logs the method change of a redirect that was already a GET', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/redirect',
      method: 'get',
      adapter: createStubAdapter([
        { status: 302, statusText: 'Found', headers: { location: '/target' } },
        { status: 200 }
      ])
    });

    expect(messagesOfType(timeline, 'info')).toEqual([
      'Preparing request to https://api.example.com/redirect',
      expect.stringMatching(/^Current time is /),
      expect.stringMatching(/^Request completed in \d+ ms$/),
      'Resolving relative redirect URL: /target → https://api.example.com/target',
      'Changed method from GET to GET for 302 redirect and removed request body',
      'Proxy mode: off',
      'SSL validation: enabled',
      'Preparing request to https://api.example.com/target',
      expect.stringMatching(/^Current time is /),
      expect.stringMatching(/^Request completed in \d+ ms$/)
    ]);
  });

  it('leaves the SSL line off a redirect to a plaintext target', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    await instance.request({
      url: 'https://api.example.com/old',
      method: 'get',
      adapter: createStubAdapter([
        { status: 302, statusText: 'Found', headers: { location: 'http://api.example.com/new' } },
        { status: 200 }
      ])
    });

    expect(messagesOfType(timeline, 'info')).toContain('Proxy mode: off');
    expect(messagesOfType(timeline, 'info')).not.toContainEqual(expect.stringContaining('SSL validation'));
  });

  it('does not log when no timeline is passed', async () => {
    const instance = createAxiosInstance();

    const response = await instance.request({
      url: 'https://api.example.com/breeds',
      method: 'get',
      adapter: createStubAdapter([{}])
    });

    expect(response.status).toBe(200);
  });
});

describe('axios-instance TLS options', () => {
  // A stub adapter replaces axios's http adapter, which is the only caller of `transport`, so these tests
  // take the transport off `instance.defaults` and call it directly, with `https.request` mocked out.
  const sendThroughTransport = (options: Parameters<typeof createAxiosInstance>[0]) => {
    const requestSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('not sent');
    });
    const transport = createAxiosInstance(options).defaults.transport as {
      request: (options: http.RequestOptions) => unknown;
    };
    expect(() => transport.request({ protocol: 'https:', hostname: 'api.example.com', path: '/' })).toThrow('not sent');
    return requestSpy.mock.calls[0][0] as https.RequestOptions;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never sets NODE_TLS_REJECT_UNAUTHORIZED on the shared extension host', async () => {
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    try {
      await createAxiosInstance({ httpsAgentOptions: { rejectUnauthorized: false } }).request({
        url: 'https://api.example.com/breeds',
        method: 'get',
        adapter: createStubAdapter([{}])
      });

      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
    } finally {
      if (previous !== undefined) {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      }
    }
  });

  it('verifies certificates by default', () => {
    expect(sendThroughTransport({}).rejectUnauthorized).toBe(true);
  });

  it('passes TLS options on the request itself, where VS Code\'s proxy agent keeps them', () => {
    const requestOptions = sendThroughTransport({
      httpsAgentOptions: { rejectUnauthorized: false, ca: 'custom-ca', passphrase: 'secret' }
    });

    expect(requestOptions).toMatchObject({ rejectUnauthorized: false, ca: 'custom-ca', passphrase: 'secret' });
  });

  it('logs SSL validation as disabled only when verification is turned off', async () => {
    const sslMessages = async (httpsAgentOptions?: https.AgentOptions) => {
      const timeline: NetworkLogEntry[] = [];
      await createAxiosInstance({ timeline, httpsAgentOptions }).request({
        url: 'https://api.example.com/redirect',
        method: 'get',
        adapter: createStubAdapter([
          { status: 302, statusText: 'Found', headers: { location: '/target' } },
          { status: 200 }
        ])
      });
      return messagesOfType(timeline, 'info').filter((message) => message.startsWith('SSL validation'));
    };

    expect(await sslMessages({ rejectUnauthorized: false })).toEqual(['SSL validation: disabled']);
    expect(await sslMessages()).toEqual(['SSL validation: enabled']);
  });
});

describe('axios-instance cookies', () => {
  const setSendCookiesPreference = (sendCookies: boolean) => {
    const state: Record<string, unknown> = { preferences: { request: { sendCookies } } };
    setPreferencesContext({
      globalState: {
        get: <T>(key: string, defaultValue?: T) => (key in state ? (state[key] as T) : defaultValue),
        update: (key: string, value: unknown) => {
          state[key] = value;
          return Promise.resolve();
        }
      }
    } as never);
  };

  const followRedirectWithCookie = async () => {
    cookieJar.removeAllCookies();
    addCookieToJar('session=abc; Path=/', 'http://api.example.com/old');

    const configs: InternalAxiosRequestConfig[] = [];
    const stub = createStubAdapter([
      { status: 301, statusText: 'Moved Permanently', headers: { location: '/new' } },
      { status: 200 }
    ]);

    await createAxiosInstance({}).request({
      url: 'http://api.example.com/old',
      method: 'get',
      adapter: (config: InternalAxiosRequestConfig) => {
        configs.push(config);
        return stub(config);
      }
    });
    return configs;
  };

  it('sends stored cookies on a redirect hop', async () => {
    setSendCookiesPreference(true);

    const configs = await followRedirectWithCookie();

    expect(configs[1].headers['cookie']).toBe('session=abc');
  });

  it('sends no cookies when the preference is off', async () => {
    setSendCookiesPreference(false);

    const configs = await followRedirectWithCookie();

    expect(configs[1].headers['cookie']).toBeUndefined();
  });
});

describe('axios-instance connection log', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      // Every case here asserts on connection lines, which a socket left in the pool would skip.
      res.setHeader('connection', 'close');
      if (req.url === '/never-responds') {
        return;
      }
      if (req.url === '/digest') {
        if (!req.headers.authorization) {
          res.writeHead(401, { 'www-authenticate': 'Digest realm="test", nonce="abc", qop="auth"' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('authorized');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => {
    server.close();
    server.closeAllConnections?.();
  });

  it('disposes owned agents only after the response body and redirect chain are complete', async () => {
    const connections = new Set<net.Socket>();
    const local = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/response' });
        res.end();
      } else {
        res.end('body');
      }
    });
    local.on('connection', (socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const defaultAgent = instance.defaults.httpsAgent as https.Agent;
    const destroyDefault = vi.spyOn(defaultAgent, 'destroy');
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const origin = 'http://127.0.0.1:' + (local.address() as { port: number }).port;
      const response = await instance.get(origin + '/redirect');
      const agent = response.config.httpAgent as http.Agent;
      const destroy = vi.spyOn(agent, 'destroy');
      const chunks: Buffer[] = [];
      for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe('body');
      expect(destroy).not.toHaveBeenCalled();
      expect(destroyDefault).not.toHaveBeenCalled();
      instance.dispose();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(destroyDefault).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(connections.size).toBe(0));
    } finally {
      instance.dispose();
      destroyDefault.mockRestore();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it.each([200, 400])('releases a request-owned agent after consuming a %i response', async (status) => {
    const connections = new Set<net.Socket>();
    const local = http.createServer((_req, res) => {
      res.writeHead(status);
      res.end('body');
    });
    local.on('connection', (socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    const instance = createAxiosInstance({ proxyMode: 'off' });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const url = 'http://127.0.0.1:' + (local.address() as { port: number }).port;
      const pending = instance.request({ url });
      if (status === 400) {
        await expect(pending).rejects.toMatchObject({ response: { status: 400 } });
      }
      const response = status === 400
        ? await pending.catch((error: AxiosError) => error.response!)
        : await pending;
      expect(response.status).toBe(status);
      const chunks: Buffer[] = [];
      for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe('body');
      await waitForResponseUpload(response.request, undefined);
      instance.dispose();
      await vi.waitFor(() => expect(connections.size).toBe(0));
    } finally {
      instance.dispose();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it('inherits the instance timeout for a prepared GraphQL introspection request', async () => {
    const instance = createAxiosInstance({ timeout: 100, proxyMode: 'off' });
    try {
      const prepared = prepareRequest({ url: baseUrl + '/never-responds', method: 'POST',
        body: { mode: 'graphql', graphql: { query: '{ __schema { types { name } } }', variables: '{}' } } });
      expect(prepared).not.toHaveProperty('timeout');
      await expect(instance.request(prepared)).rejects.toMatchObject({
        code: AxiosError.ECONNABORTED, message: 'timeout of 100ms exceeded'
      });
    } finally {
      instance.dispose();
    }
  });

  it.each([0, 250])('keeps a prepared request timeout override of %d', async (timeout) => {
    const instance = createAxiosInstance({ timeout: 100, proxyMode: 'off' });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await instance.request({ ...prepareRequest({ url: baseUrl, method: 'GET', timeout }), adapter });
      expect(adapter.mock.calls[0][0].timeout).toBe(timeout);
    } finally {
      instance.dispose();
    }
  });

  it.each([
    { mode: 'system' as const, system: {}, managed: true },
    { mode: 'system' as const, system: { no_proxy: '127.0.0.1' }, managed: false },
    { mode: 'off' as const, system: {}, managed: false }
  ])('delegates only an unresolved system route to the host ($mode, managed=$managed)', async ({ mode, system, managed }) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue(system);
    const hostRequest = vi.spyOn(http, 'request');
    const instance = createAxiosInstance({ proxyMode: mode });
    try {
      const response = await instance.get(baseUrl + '/ping');
      (response.data as Readable).resume();
      expect(response.status).toBe(200);
      expect(hostRequest).toHaveBeenCalledTimes(managed ? 1 : 0);
    } finally {
      instance.dispose();
      hostRequest.mockRestore();
      discovery.mockRestore();
    }
  });

  it('retries a rejected system discovery without poisoning the instance', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig')
      .mockRejectedValueOnce(new Error('discovery failed')).mockResolvedValue({ no_proxy: '127.0.0.1' });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await expect(instance.get(baseUrl, { adapter })).rejects.toThrow('discovery failed');
      expect(adapter).not.toHaveBeenCalled();
      await expect(instance.get(baseUrl, { adapter })).resolves.toMatchObject({ status: 200 });
      await expect(instance.get(baseUrl, { adapter })).resolves.toMatchObject({ status: 200 });
      expect(discovery).toHaveBeenCalledTimes(3);
      expect(adapter).toHaveBeenCalledTimes(2);
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it('serializes parameters once for both routing and dispatch', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const serialize = vi.fn(() => 'nonce=one');
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await instance.get('/ping', { baseURL: 'http://example.test', params: { nonce: 'one' }, paramsSerializer: { serialize }, adapter });
      expect(serialize).toHaveBeenCalledTimes(1);
      expect(adapter.mock.calls[0][0].url).toBe('http://example.test/ping?nonce=one');
      expect(adapter.mock.calls[0][0].params).toBeUndefined();
    } finally {
      instance.dispose();
    }
  });

  it('preserves query serialization failures as bad requests', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const serialize = vi.fn(() => { throw new Error('serializer failed'); });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await expect(instance.get('http://example.test/', { params: { q: 1 }, paramsSerializer: { serialize }, adapter }))
        .rejects.toMatchObject({ code: AxiosError.ERR_BAD_REQUEST, message: 'serializer failed' });
      expect(serialize).toHaveBeenCalledTimes(1);
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      instance.dispose();
    }
  });

  it('selects a manual proxy for a baseURL-only request', async () => {
    const instance = createAxiosInstance({ proxyMode: 'on', proxyConfig: { hostname: 'manual.test', port: 8080 } });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await instance.get('', { baseURL: 'http://example.test/', adapter });
      expect(adapter.mock.calls[0][0].httpAgent.proxy.hostname).toBe('manual.test');
      await expect(instance.get('relative', { adapter })).rejects.toMatchObject({ code: AxiosError.ERR_INVALID_URL });
    } finally {
      instance.dispose();
    }
  });

  it('does not reuse a provisional snapshot for a concurrent target', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockImplementation(async (target) =>
      target?.protocol === 'http:'
        ? { http_proxy: 'http://first-proxy.test:8080', source: 'environment-pending' }
        : { https_proxy: 'http://secure-proxy.test:8080' });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const plain = vi.fn(createStubAdapter([{ status: 200 }]));
    const secure = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await Promise.all([
        instance.get('http://plain.test/', { adapter: plain }),
        instance.get('https://secure.test/', { adapter: secure })
      ]);
      expect(plain.mock.calls[0][0].httpAgent.proxy.hostname).toBe('first-proxy.test');
      expect(secure.mock.calls[0][0].httpsAgent.proxy.hostname).toBe('secure-proxy.test');
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it('refreshes a provisional environment snapshot on a redirect', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig')
      .mockResolvedValueOnce({ http_proxy: 'http://proxy.test:8080', source: 'environment-pending' })
      .mockResolvedValueOnce({ https_proxy: 'http://next-proxy.test:8080' });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([
      { status: 302, headers: { location: 'https://next.test/' } }, { status: 200 }
    ]));
    try {
      await instance.get('http://first.test/', { adapter });
      expect(discovery).toHaveBeenCalledTimes(2);
      expect(adapter.mock.calls[1][0].httpsAgent).toBeDefined();
      expect(adapter.mock.calls[1][0].httpsAgent.proxy.hostname).toBe('next-proxy.test');
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it('restores the host transport and default agent when a redirect has no system route', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ http_proxy: 'http://proxy.test:8080' });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const configs: InternalAxiosRequestConfig[] = [];
    const stub = createStubAdapter([{ status: 302, headers: { location: 'https://managed.test/next' } }, { status: 200 }]);
    const hostRequest = vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('host transport reached'); });
    try {
      await instance.request({ url: 'http://example.test/start', adapter: (config) => {
        configs.push(config);

        return stub(config);
      } });
      expect(configs).toHaveLength(2);
      expect(configs[0].httpAgent).toBeDefined();
      expect(configs[1].httpAgent).toBeUndefined();
      expect(configs[1].httpsAgent).toBe(instance.defaults.httpsAgent);
      expect(() => configs[1].transport.request({ protocol: 'https:', hostname: 'managed.test' })).toThrow('host transport reached');
      expect(hostRequest).toHaveBeenCalledTimes(1);
    } finally {
      instance.dispose();
      hostRequest.mockRestore();
      discovery.mockRestore();
    }
  });

  it('restores explicit routing when a host-managed redirect matches a bypass', async () => {
    const target = new URL(baseUrl + '/ping');
    const redirect = http.createServer((_req, res) => {
      res.writeHead(302, { Location: target.href });
      res.end();
    });
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ no_proxy: target.host });
    const hostRequest = vi.spyOn(http, 'request');
    const instance = createAxiosInstance({ proxyMode: 'system' });
    try {
      redirect.listen(0, '127.0.0.1');
      await once(redirect, 'listening');
      const start = 'http://127.0.0.1:' + (redirect.address() as net.AddressInfo).port + '/start';
      const response = await instance.get(start);
      for await (const _chunk of response.data as Readable) {
        // Consume the final response before disposing the direct agent.
      }
      expect(response.status).toBe(200);
      expect(response.config.httpAgent).toBeInstanceOf(http.Agent);
      expect(response.config.httpsAgent).toBeUndefined();
      expect(hostRequest).toHaveBeenCalledTimes(1);
      expect(hostRequest.mock.calls[0][0]).toMatchObject({ path: '/start' });
    } finally {
      instance.dispose();
      hostRequest.mockRestore();
      discovery.mockRestore();
      redirect.closeAllConnections();
      await new Promise<void>((resolve) => redirect.close(() => resolve()));
    }
  });

  it.each(['off', 'on', 'system'] as const)('rejects unresolved relative URLs explicitly in %s mode', async (proxyMode) => {
    const instance = createAxiosInstance({ proxyMode });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await expect(instance.get('/health', { adapter })).rejects.toMatchObject({
        code: AxiosError.ERR_INVALID_URL,
        message: 'An absolute request URL or a valid baseURL is required'
      });
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      instance.dispose();
    }
  });

  it('resolves relative URLs with an absolute baseURL', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off' });
    try {
      const response = await instance.get('/ping', { baseURL: baseUrl });
      for await (const _chunk of response.data as Readable) {
        // Consume the response before agent disposal.
      }
      expect(response.status).toBe(200);
    } finally {
      instance.dispose();
    }
  });

  it('preserves long managed timeouts across redirect hops without a shorter adapter timer', async () => {
    const timeout = MAX_TIMER_DELAY_MS + 100;
    const instance = createAxiosInstance({ proxyMode: 'off', timeout });
    const adapter = vi.fn(createStubAdapter([{ status: 302, headers: { location: '/next' } }, { status: 200 }]));
    try {
      await instance.get(baseUrl + '/start', { adapter });
      expect(adapter).toHaveBeenCalledTimes(2);
      for (const [config] of adapter.mock.calls) {
        expect(config.timeout).toBe(0);
        expect(config).toMatchObject({ metadata: { requestedTimeout: timeout } });
      }
    } finally {
      instance.dispose();
    }
  });

  it('retains a Node-safe adapter timeout for a caller-owned transport', async () => {
    const instance = createAxiosInstance({ timeout: MAX_TIMER_DELAY_MS + 100 });
    const transport = { request: vi.fn() };
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await instance.get(baseUrl, { transport, adapter });
      expect(adapter.mock.calls[0][0].timeout).toBe(MAX_TIMER_DELAY_MS);
      expect(adapter.mock.calls[0][0].transport.request).toBe(transport.request);
    } finally {
      instance.dispose();
    }
  });

  it('still honours the request timeout while logging the connection', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline, timeout: 250 });

    const error = await instance.request({ url: `${baseUrl}/never-responds`, method: 'get' })
      .then(() => null, (err: AxiosError) => err);

    expect(error?.code).toBe(AxiosError.ECONNABORTED);
    expect(error?.message).toBe('timeout of 250ms exceeded');
  });

  it('keeps the Axios timeout error contract for a stalled HTTP request', async () => {
    await expect(createAxiosInstance({ proxyMode: 'off' }).request({
      url: baseUrl + '/never-responds', timeout: 100,
      timeoutErrorMessage: 'custom timeout', transitional: { clarifyTimeoutError: true }
    })).rejects.toMatchObject({ code: AxiosError.ETIMEDOUT, message: 'custom timeout' });
  });

  it('still answers a digest challenge after the log interceptors run', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({
      timeline,
      digestConfig: { username: 'user', password: 'pass' }
    });

    const response = await instance.request({ url: `${baseUrl}/digest`, method: 'get' });
    (response.data as Readable).resume();

    expect(response.status).toBe(200);
    // The challenge is logged as its own hop, then the retry carries the credentials.
    expect(messagesOfType(timeline, 'response')).toEqual(['HTTP/1.1 401 Unauthorized', 'HTTP/1.1 200 OK']);
    expect(messagesOfType(timeline, 'requestHeader').filter((header) => header.startsWith('Authorization: Digest'))).toHaveLength(1);
  });

  it('logs the headers that went out, not the ones axios had before the adapter ran', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    const response = await instance.request({
      url: `${baseUrl}/ping`,
      method: 'post',
      data: '{"name":"tom"}',
      headers: { 'Content-Type': 'application/json', 'x-dropped': false as unknown as string }
    });
    (response.data as Readable).resume();

    const headers = messagesOfType(timeline, 'requestHeader');
    expect(headers).toContain('Content-Type: application/json');
    expect(headers).toContain('User-Agent: bruno-runtime/1.0');
    expect(headers).toContain('Content-Length: 14');
    expect(headers).toContainEqual(expect.stringMatching(/^Accept-Encoding: gzip/));
    expect(headers).toContainEqual(expect.stringMatching(/^Host: 127\.0\.0\.1:\d+$/));
    expect(headers).toContain('Connection: keep-alive');
    expect(headers).toContainEqual(expect.stringMatching(/^request-start-time: \d+$/));
    expect(headers).not.toContainEqual(expect.stringContaining('x-dropped'));
  });

  it('names the proxy between the header block and the connection trace', async () => {
    const timeline: NetworkLogEntry[] = [];
    const proxyPort = (server.address() as { port: number }).port;
    const instance = createAxiosInstance({
      timeline,
      proxyMode: 'on',
      proxyConfig: { protocol: 'http', hostname: '127.0.0.1', port: proxyPort }
    });

    const response = await instance.request({ url: 'http://api.example.com/ping', method: 'get' });
    (response.data as Readable).resume();

    const messages = timeline.map((entry) => (entry.message as string) ?? '');
    const proxyLines = messages.filter((message) => message.startsWith('Proxy mode:'));
    const proxyLine = messages.indexOf(`Proxy mode: on | http://127.0.0.1:${proxyPort}`);

    expect(proxyLines).toEqual([`Proxy mode: on | http://127.0.0.1:${proxyPort}`]);
    expect(proxyLine).toBeGreaterThan(typesOf(timeline).lastIndexOf('requestHeader'));
    expect(proxyLine).toBeLessThan(messages.findIndex((message) => message.startsWith('Trying ')));
  });

  it('preserves the URL authority and custom Host header on a forward proxy', async () => {
    const proxy = http.createServer((req, res) => {
      res.end(JSON.stringify({ target: req.url, host: req.headers.host }));
    });
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port }
      });
      for (const headers of [{ Host: 'virtual.example' }, {}]) {
        const response = await instance.request({ url: 'http://192.0.2.10:8080/ping', params: { q: 'one' }, headers });
        const chunks: Buffer[] = [];
        for await (const chunk of response.data as Readable) {
          chunks.push(Buffer.from(chunk));
        }
        expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
          target: 'http://192.0.2.10:8080/ping?q=one',
          host: headers.Host || '192.0.2.10:8080'
        });
      }
    } finally {
      proxy.close();
      proxy.closeAllConnections?.();
    }
  });

  it('uses system proxy variables for HTTP and bypasses when requested', async () => {
    const proxyPort = (server.address() as { port: number }).port;
    // On Windows only stub one spelling per key, including during restoration.
    // On POSIX both spellings must be cleared before assigning a value.
    const names = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
    const clearNames = process.platform === 'win32' ? names : [...names, ...names.map((name) => name.toUpperCase())];
    for (const name of clearNames) {
      vi.stubEnv(name, '');
    }
    vi.stubEnv('http_proxy', `http://127.0.0.1:${proxyPort}`);
    // Override the OS bypass list as well. Keep the real shared environment parser,
    // but exclude OS PAC from the result consumed by this environment-only test.
    vi.stubEnv('no_proxy', 'unrelated.invalid');
    vi.mocked(discoverSystemProxy).mockClear();
    const proxyRequests: string[] = [];
    const recordProxyRequest = (req: http.IncomingMessage) => {
      proxyRequests.push(req.url || '');
    };
    server.on('request', recordProxyRequest);
    try {
      const proxied = await createAxiosInstance({ proxyMode: 'system' }).request({ url: 'http://api.example.com/ping', method: 'get' });
      (proxied.data as Readable).resume();
      expect(proxied.status).toBe(200);

      vi.stubEnv('http_proxy', '');
      vi.stubEnv(process.platform === 'win32' ? 'all_proxy' : 'ALL_PROXY', `http://127.0.0.1:${proxyPort}`);
      const fallback = await createAxiosInstance({ proxyMode: 'system' }).request({ url: 'http://api.example.com/ping', method: 'get' });
      (fallback.data as Readable).resume();
      expect(fallback.status).toBe(200);

      vi.stubEnv('no_proxy', '127.0.0.1');
      // An unreachable proxy makes an accidental proxy connection fail instead of appearing to pass.
      vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
      const bypassed = await createAxiosInstance({ proxyMode: 'system' }).request({ url: `${baseUrl}/ping`, method: 'get' });
      (bypassed.data as Readable).resume();
      expect(bypassed.status).toBe(200);
      const off = await createAxiosInstance({ proxyMode: 'off' }).request({ url: `${baseUrl}/ping`, method: 'get' });
      (off.data as Readable).resume();
      expect(off.status).toBe(200);
      expect(proxyRequests.filter((url) => url === 'http://api.example.com/ping')).toHaveLength(2);
    } finally {
      server.off('request', recordProxyRequest);
      vi.unstubAllEnvs();
    }
  }, 45_000);

  it('cancels a request waiting for shared discovery without canceling another request', async () => {
    let finishDiscovery!: (config: proxyUtils.SystemProxyConfig) => void;
    const shared = new Promise<proxyUtils.SystemProxyConfig>((resolve) => { finishDiscovery = resolve; });
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockReturnValue(shared);
    const controller = new AbortController();
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      const canceled = instance.request({ url: 'http://example.com', signal: controller.signal, adapter });
      const cancellation = expect(canceled).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      const other = instance.request({ url: 'http://example.com', adapter });
      let canceledInTime = false;
      const observed = cancellation.then(() => { canceledInTime = true; });
      const [response] = await Promise.all([
        other,
        observed,
        vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(2)).then(async () => {
          controller.abort();
          await vi.waitFor(() => expect(canceledInTime).toBe(true), { timeout: 1000 });
          expect(adapter).not.toHaveBeenCalled();
          finishDiscovery({});
        })
      ]);
      expect(response.status).toBe(200);
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(discovery).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
      finishDiscovery?.({});
      discovery.mockRestore();
    }
  });

  it('cancels while PAC resolution is pending and ignores its late result', async () => {
    let finishResolution!: (route: proxyUtils.ProxyRoute) => void;
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ pac_url: 'http://pac.example.com/proxy.pac' });
    const resolution = vi.spyOn(proxyUtils, 'resolveProxyRoute').mockImplementation(() =>
      new Promise((resolve) => { finishResolution = resolve; }));
    const controller = new AbortController();
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      const request = createAxiosInstance({ proxyMode: 'system' }).request({ url: 'http://example.com', signal: controller.signal, adapter });
      const cancellation = expect(request).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      let canceledInTime = false;
      const observed = cancellation.then(() => { canceledInTime = true; });
      await Promise.all([
        observed,
        vi.waitFor(() => expect(resolution).toHaveBeenCalledTimes(1)).then(async () => {
          controller.abort();
          await vi.waitFor(() => expect(canceledInTime).toBe(true), { timeout: 1000 });
        })
      ]);
      finishResolution({ kind: 'direct' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      finishResolution?.({ kind: 'direct' });
      resolution.mockRestore();
      discovery.mockRestore();
    }
  });

  it('rejects mismatched destination TLS credentials before opening a CONNECT socket', async () => {
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
    });
    const connected = vi.fn();
    proxy.on('connection', connected);
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port },
        httpsAgentOptions: { cert: destinationTestTls.cert, key: proxyTestTls.key, rejectUnauthorized: false }
      });
      await expect(instance.get('https://192.0.2.10/', { timeout: 1000 }))
        .rejects.toMatchObject({ code: 'ERR_OSSL_X509_KEY_VALUES_MISMATCH' });
      expect(connected).not.toHaveBeenCalled();
    } finally {
      instance?.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 5000);

  it.each(['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h', 'socks'].flatMap((protocol) =>
    ['http', 'https'].flatMap((scheme) =>
      ['timeout', 'cancel'].flatMap((mode) => (protocol === 'https' ? [false, true] : [false])
        .map((stallTls) => ({ protocol, scheme, mode, stallTls }))))))(
    'closes a stalled $protocol proxy connection for a $scheme target on $mode (TLS stall: $stallTls)', async ({ protocol, scheme, mode, stallTls }) => {
    const sockets = new Set<net.Socket>();
    let receivedConnect!: () => void;
    let closed!: () => void;
    const connectReceived = new Promise<void>((resolve) => { receivedConnect = resolve; });
    const peerClosed = new Promise<void>((resolve) => { closed = resolve; });
    const accept = (socket: net.Socket) => {
      sockets.add(socket);
      socket.on('data', () => receivedConnect());
      socket.on('error', () => undefined);
      socket.on('close', () => { sockets.delete(socket); closed(); });
    };
    // For a raw TLS stall, read the ClientHello without replying. The other
    // HTTPS cases complete TLS and then stall the actual HTTP/CONNECT request.
    const proxy = protocol === 'https' && !stallTls ? tls.createServer(proxyTestTls, accept) : net.createServer(accept);
    // Also track the underlying TCP socket before a TLS handshake completes.
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const controller = new AbortController();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const guard = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Proxy handshake did not settle and close')), 4000);
      });
      const timeline: NetworkLogEntry[] = [];
      const instance = createAxiosInstance({
        timeline,
        proxyMode: 'on',
        httpsAgentOptions: { rejectUnauthorized: false },
        proxyConfig: { protocol, hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port }
      });
      const request = instance.request({
        // Literal target avoids external DNS for SOCKS4 and SOCKS5.
        url: scheme + '://192.0.2.10', signal: controller.signal, timeout: mode === 'timeout' ? 1000 : 0
      });
      const failure = expect(request).rejects.toMatchObject({
        code: mode === 'timeout' ? AxiosError.ECONNABORTED : AxiosError.ERR_CANCELED
      });
      await Promise.race([
        Promise.all([
          failure,
          peerClosed,
          connectReceived.then(() => { if (mode === 'cancel') controller.abort(); })
        ]),
        guard
      ]);
      expect(timeline.filter((entry) => entry.message?.startsWith('Trying '))).toHaveLength(1);
    } finally {
      clearTimeout(watchdog);
      controller.abort();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 6000);

  it.each(['http', 'https'] as const)('bounds incomplete CONNECT headers over %s without a request timeout', async (protocol) => {
    const sockets = new Set<net.Socket>();
    let closed!: () => void;
    const peerClosed = new Promise<void>((resolve) => { closed = resolve; });
    const accept = (socket: net.Socket) => {
      socket.on('error', () => undefined);
      socket.once('close', closed);
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\nX-Large: ' + 'x'.repeat(Math.floor(http.maxHeaderSize / 2)));
        // Never terminate the headers; the parser must enforce the limit as
        // bytes arrive, independently of the configured request deadline.
        socket.write('x'.repeat(http.maxHeaderSize));
      });
    };
    const proxy = protocol === 'https' ? tls.createServer(proxyTestTls, accept) : net.createServer(accept);
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { protocol, hostname: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port },
        httpsAgentOptions: { rejectUnauthorized: false }
      });
      const assertion = expect(instance.get('https://192.0.2.10/', { timeout: 0, signal: controller.signal }))
        .rejects.toMatchObject({ code: 'HPE_HEADER_OVERFLOW' });
      await Promise.race([
        Promise.all([assertion, peerClosed]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Oversized CONNECT headers were not rejected')), 3000);
        })
      ]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      instance?.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 6000);

  it('does not expose SOCKS credentials in negotiation errors or their causes', async () => {
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      socket.once('data', () => socket.end(Buffer.from([5, 255])));
    });
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    const password = 'private-proxy-password';
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { protocol: 'socks5h', hostname: '127.0.0.1',
          port: (proxy.address() as { port: number }).port,
          auth: { username: 'proxy-user', password } }
      });
      const error = await instance.get('http://example.test/', { timeout: 2000 }).then(
        () => { throw new Error('Expected SOCKS negotiation failure'); },
        (failure: AxiosError) => failure
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('options');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause).not.toHaveProperty('options');
      expect(error.message).not.toContain(password);
      expect((error.cause as Error | undefined)?.message || '').not.toContain(password);
    } finally {
      instance?.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  });

  it('preserves authenticated SOCKS5h routing and pooling after a separate handshake is canceled', async () => {
    const sockets = new Set<net.Socket>();
    const messages: string[] = [];
    let connections = 0;
    let stalled = false;
    let stalledClosed = false;
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => sockets.delete(socket));
      if (++connections === 1) {
        socket.on('data', () => { stalled = true; });
        socket.on('close', () => { stalledClosed = true; });

        return;
      }

      let stage = 0;
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        // Consume complete SOCKS frames, including when TCP fragments them.
        while (true) {
          if (stage === 0) {
            if (buffered.length < 2 || buffered.length < 2 + buffered[1]) {
              return;
            }
            messages.push('greeting:' + buffered.subarray(2, 2 + buffered[1]).includes(2));
            buffered = buffered.subarray(2 + buffered[1]);
            socket.write(Buffer.from([5, 2]));
          } else if (stage === 1) {
            if (buffered.length < 2 || buffered.length < 3 + buffered[1]) {
              return;
            }
            const userLength = buffered[1];
            if (buffered.length < 3 + userLength) {
              return;
            }
            const passwordLength = buffered[2 + userLength];
            const frameLength = 3 + userLength + passwordLength;
            if (buffered.length < frameLength) {
              return;
            }
            messages.push('auth:' + buffered.subarray(2, 2 + userLength).toString() + ':' +
              buffered.subarray(3 + userLength, frameLength).toString());
            buffered = buffered.subarray(frameLength);
            socket.write(Buffer.from([1, 0]));
          } else if (stage === 2) {
            if (buffered.length < 5) {
              return;
            }
            const length = buffered[4];
            if (buffered.length < 7 + length) {
              return;
            }
            messages.push('destination:' + buffered[3] + ':' + buffered.subarray(5, 5 + length).toString());
            buffered = buffered.subarray(7 + length);
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          } else {
            const end = buffered.indexOf('\r\n\r\n');
            if (end < 0) {
              return;
            }
            buffered = buffered.subarray(end + 4);
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
            continue;
          }
          stage++;
        }
      });
    });
    const controller = new AbortController();
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: {
          protocol: 'socks5h', hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port,
          auth: { username: 'user', password: 'pass' }
        }
      });
      const url = 'http://example.test/';
      const canceled = instance.request({ url, signal: controller.signal, timeout: 3000 });
      const failure = expect(canceled).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      const [, otherResponse] = await Promise.all([
        failure,
        vi.waitFor(() => expect(stalled).toBe(true)).then(() => {
          // If the assertion has already failed, cleanup aborts this controller.
          controller.signal.throwIfAborted();
          const other = instance.request({ url, timeout: 3000 });
          controller.abort();

          return other;
        })
      ]);
      await vi.waitFor(() => expect(stalledClosed).toBe(true));
      for (const initial of [otherResponse, undefined]) {
        const response = initial || await instance.request({ url, timeout: 3000 });
        const chunks: Buffer[] = [];
        for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).toString()).toBe('ok');
        // Node returns a consumed socket to the pool on the next turn.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(messages).toEqual(['greeting:true', 'auth:user:pass', 'destination:3:example.test']);
      expect(connections).toBe(2);
    } finally {
      controller.abort();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 6000);

  it.each(['http', 'socks5h'])('verifies the TLS destination rather than the %s proxy identity', async (protocol) => {
    const sockets = new Set<net.Socket>();
    const sni: Array<string | false> = [];
    const track = (socket: net.Socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => sockets.delete(socket));
    };
    const hosts: Array<string | undefined> = [];
    const origin = https.createServer(destinationTestTls, (req, res) => {
      hosts.push(req.headers.host);
      res.end('ok');
    });
    origin.on('connection', track);
    origin.on('secureConnection', (socket) => sni.push(socket.servername));
    let originPort: number;

    // Relay only to the local test server; no external DNS or connections.
    const relay = (client: net.Socket, reply: string | Buffer, head: Buffer) => {
      const upstream = net.connect(originPort, '127.0.0.1');
      track(upstream);
      client.once('close', () => upstream.destroy());
      upstream.once('close', () => client.destroy());
      upstream.once('connect', () => {
        client.write(reply);
        if (head.length) {
          upstream.write(head);
        }
        client.pipe(upstream).pipe(client);
        client.resume();
      });
    };
    const proxy = protocol === 'http' ? http.createServer() : net.createServer((socket) => {
      let stage = 0;
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (stage === 0) {
          if (buffered.length < 2 || buffered.length < 2 + buffered[1]) {
            return;
          }
          buffered = buffered.subarray(2 + buffered[1]);
          socket.write(Buffer.from([5, 0]));
          stage = 1;
        }
        if (buffered.length < 5) {
          return;
        }
        const length = buffered[3] === 1 ? 4 : buffered[3] === 4 ? 16 : buffered[3] === 3 ? 1 + buffered[4] : 0;
        if (!length) {
          socket.destroy();

          return;
        }
        if (buffered.length < 6 + length) {
          return;
        }
        socket.off('data', onData);
        socket.pause();
        relay(socket, Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]), buffered.subarray(6 + length));
      };
      socket.on('data', onData);
    });
    proxy.on('connection', track);
    if (proxy instanceof http.Server) {
      proxy.on('connect', (_req, socket, head) =>
        relay(socket as net.Socket, 'HTTP/1.1 200 Connection Established\r\n\r\n', head));
    }
    try {
      origin.listen(0, '127.0.0.1');
      await once(origin, 'listening');
      originPort = (origin.address() as net.AddressInfo).port;
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { protocol, hostname: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port },
        httpsAgentOptions: { ca: destinationTestTls.cert, rejectUnauthorized: true }
      });
      const request = async (host: string, hostHeader?: string) => {
        const response = await instance.request({
          url: 'https://' + host + '/', timeout: 3000,
          ...(hostHeader && { headers: { Host: hostHeader } })
        });
        const chunks: Buffer[] = [];
        for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));

        return Buffer.concat(chunks).toString();
      };
      expect(await request('192.0.2.10')).toBe('ok');
      expect(sni).toEqual([false]);
      await expect(request('192.0.2.11')).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
      expect(await request('origin.example.test', 'virtual.example.test')).toBe('ok');
      expect(sni.at(-1)).toBe('origin.example.test');
      expect(hosts.at(-1)).toBe('virtual.example.test');
      await expect(request('wrong.example.test', 'origin.example.test')).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await Promise.all([
        new Promise<void>((resolve) => proxy.close(() => resolve())),
        new Promise<void>((resolve) => origin.close(() => resolve()))
      ]);
    }
  }, 10000);

  it.each(['on', 'system'] as const)('leaves data URLs on the normal Axios path in %s mode', async (proxyMode) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig');
    const resolution = vi.spyOn(proxyUtils, 'resolveProxyRoute');
    try {
      const serialize = vi.fn(() => { throw new Error('data URL must not serialize params'); });
      const response = await createAxiosInstance({ proxyMode, proxyConfig: {} }).request({
        url: 'data:text/plain,hello', method: 'get', responseType: 'text',
        params: { unused: 1 }, paramsSerializer: { serialize }
      });
      expect(serialize).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(response.data).toBe('hello');
      expect(discovery).not.toHaveBeenCalled();
      expect(resolution).not.toHaveBeenCalled();
    } finally {
      resolution.mockRestore();
      discovery.mockRestore();
    }
  });

  it('does not send a request through a direct route when manual proxy configuration is incomplete', async () => {
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    await expect(createAxiosInstance({ proxyMode: 'on', proxyConfig: {} }).request({
      url: 'http://example.test', adapter
    })).rejects.toThrow('Invalid proxy configuration');
    expect(adapter).not.toHaveBeenCalled();
  });

  it('reuses and disposes the host-managed NTLM HTTP agent', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({});
    const sockets = new Set<net.Socket>();
    const observed: net.Socket[] = [];
    const local = http.createServer((req, res) => {
      observed.push(req.socket);
      if (!req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'NTLM', 'Content-Length': 0 });
        res.end();
      } else {
        res.end('ok');
      }
    });
    local.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const instance = createAxiosInstance({
      proxyMode: 'system',
      ntlmConfig: { username: 'user', password: 'pass' }
    });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const response = await instance.get('http://127.0.0.1:' + (local.address() as { port: number }).port);
      const chunks: Buffer[] = [];
      for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe('ok');
      expect(observed).toHaveLength(2);
      expect(observed[0]).toBe(observed[1]);
      expect(sockets.size).toBe(1);
      instance.dispose();
      await vi.waitFor(() => expect(sockets.size).toBe(0));
    } finally {
      instance.dispose();
      discovery.mockRestore();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it.each([650, 1101])('refreshes the deadline on an NTLM authentication retry consuming %dms without replacing the route', async (retryElapsed) => {
    const sockets = new Set<net.Socket>();
    const observed: Array<{ socket: net.Socket; authorization?: string }> = [];
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const server = http.createServer((req, res) => {
      observed.push({ socket: req.socket, authorization: req.headers.authorization });
      // A fresh retry must have its own budget, and must still expire.
      elapsed += req.headers.authorization ? retryElapsed : 650;
      if (!req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'NTLM', 'Content-Length': 0 });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Length': 2 });
        res.end('ok');
      }
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'off',
        ntlmConfig: { username: 'user', password: 'pass' }
      });
      const pending = instance.request({
        url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
        timeout: 1100
      });
      if (retryElapsed > 1100) {
        await expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      } else {
        const response = await pending;
        (response.data as Readable).resume();
        expect(response.status).toBe(200);
      }
      expect(observed).toHaveLength(2);
      expect(observed[1].authorization).toMatch(/^NTLM /);
      expect(observed[1].socket).toBe(observed[0].socket);
      expect(elapsed).toBe(650 + retryElapsed);
    } finally {
      instance?.dispose();
      clock.mockRestore();
      sockets.forEach((socket) => socket.destroy());
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 6000);

  it('counts pending PAC resolution against the request deadline', async () => {
    let finishResolution!: (route: proxyUtils.ProxyRoute) => void;
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ pac_url: 'http://pac.example.com/proxy.pac' });
    const resolution = vi.spyOn(proxyUtils, 'resolveProxyRoute').mockImplementation(() =>
      new Promise((resolve) => { finishResolution = resolve; }));
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await expect(createAxiosInstance({ proxyMode: 'system' }).request({ url: 'http://example.com', timeout: 100, adapter }))
        .rejects.toMatchObject({ code: AxiosError.ECONNABORTED, message: 'timeout of 100ms exceeded' });
      expect(resolution).toHaveBeenCalledTimes(1);
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      finishResolution?.({ kind: 'direct' });
      resolution.mockRestore();
      discovery.mockRestore();
    }
  });

  it('uses an OS proxy discovered by the shared resolver without environment variables', async () => {
    const proxyPort = (server.address() as { port: number }).port;
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({
      http_proxy: `http://127.0.0.1:${proxyPort}`, source: 'system'
    });
    try {
      const instance = createAxiosInstance({ proxyMode: 'system' });
      const response = await instance.request({ url: 'http://api.example.com/ping' });
      (response.data as Readable).resume();
      expect(response.status).toBe(200);
      expect(discovery).toHaveBeenCalledTimes(1);

      const direct = await createAxiosInstance({ proxyMode: 'off' }).request({ url: `${baseUrl}/ping` });
      (direct.data as Readable).resume();
      expect(direct.status).toBe(200);
      expect(discovery).toHaveBeenCalledTimes(1);
    } finally {
      discovery.mockRestore();
    }
  });

  it('re-evaluates the bypass list for a redirected request', async () => {
    const directHeaders: Array<string | undefined> = [];
    const proxyHeaders: Array<string | undefined> = [];
    const direct = http.createServer((req, res) => {
      directHeaders.push(req.headers['proxy-authorization']);
      res.end('direct');
    });
    const proxy = http.createServer((req, res) => {
      proxyHeaders.push(req.headers['proxy-authorization']);
      const directPort = (direct.address() as net.AddressInfo).port;
      res.writeHead(302, { location: `http://127.0.0.1:${directPort}/target` });
      res.end();
    });
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      direct.listen(0, '127.0.0.1');
      await once(direct, 'listening');
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port, bypassProxy: '127.0.0.1' }
      });
      const credential = 'Basic ' + Buffer.from('proxy-user:proxy-pass').toString('base64');
      const response = await instance.request({
        url: 'http://api.example.com/redirect', method: 'get', headers: { 'pRoXy-AuThOrIzAtIoN': credential }
      });
      const chunks: Buffer[] = [];
      for await (const chunk of response.data as Readable) {
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).toString()).toBe('direct');
      expect(proxyHeaders).toEqual([credential]);
      expect(directHeaders).toEqual([undefined]);
      const standalone = await instance.get('http://127.0.0.1:' + (direct.address() as net.AddressInfo).port, {
        headers: { 'Proxy-Authorization': credential }
      });
      for await (const _chunk of standalone.data as Readable) {
        // Wait for the direct response before disposal.
      }
      expect(directHeaders).toEqual([undefined, undefined]);
    } finally {
      instance?.dispose();
      for (const fixture of [proxy, direct]) {
        fixture.closeAllConnections();
        if (fixture.listening) {
          await new Promise<void>((resolve) => fixture.close(() => resolve()));
        }
      }
    }
  });

  it.each(['http', 'https'])('keeps authenticated %s proxy credentials out of library DEBUG output', async (protocol) => {
    // debug is a transitive dependency of the pinned agents. Capture its real
    // output, rather than replacing the agents with mocks.
    const debug = require('debug') as {
      disable: () => string;
      enable: (names: string) => void;
      log: (...args: unknown[]) => void;
    };
    let previous: string | undefined;
    const previousLog = debug.log;
    const messages: string[] = [];
    const observed: Array<string | undefined> = [];
    const sockets = new Set<net.Socket>();
    const accept: http.RequestListener = (req, res) => {
      observed.push(req.headers['proxy-authorization']);
      req.resume();
      res.writeHead(200, { 'Content-Length': 2 });
      res.end('ok');
    };
    const proxy = protocol === 'https' ? https.createServer(proxyTestTls, accept) : http.createServer(accept);
    proxy.on('connect', (req, socket) => {
      observed.push(req.headers['proxy-authorization']);
      // Exercise CONNECT authentication without depending on an external TLS destination.
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      previous = debug.disable();
      debug.log = (...args) => { messages.push(format(...args)); };
      debug.enable('http-proxy-agent,https-proxy-agent,https-proxy-agent:*');
      const username = 'test-proxy-user@local';
      const password = 'test-proxy-password:secret';
      const credential = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
      instance = createAxiosInstance({
        proxyMode: 'on',
        httpsAgentOptions: { rejectUnauthorized: false },
        proxyConfig: { protocol, hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port,
          auth: { username, password } }
      });
      for (const url of ['http://example.test/', 'https://example.test/']) {
        const response = await instance.request({ url, method: 'post', data: 'test-body', timeout: 2000, validateStatus: () => true });
        (response.data as Readable).resume();
        expect(response.status).toBe(url.startsWith('https:') ? 407 : 200);
      }
      expect(observed).toEqual([credential, credential]);
      const output = messages.join('\n');
      expect(output).toContain('Creating new');
      for (const secret of [username, password, encodeURIComponent(username), encodeURIComponent(password), credential, 'test-body']) {
        expect(output).not.toContain(secret);
      }
    } finally {
      instance?.dispose();
      if (previous !== undefined) {
        debug.disable();
        debug.enable(previous);
        debug.log = previousLog;
      }
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 6000);

  it('keeps the proxy password out of the log', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({
      timeline,
      proxyMode: 'on',
      proxyConfig: {
        protocol: 'http',
        hostname: '127.0.0.1',
        port: (server.address() as { port: number }).port,
        auth: { username: 'proxyuser', password: 'sup3rs3cret' }
      }
    });

    // The forward-proxy agent injects Proxy-Authorization before headers are logged.
    const response = await instance.request({ url: 'http://api.example.com/ping', method: 'get' });
    (response.data as Readable).resume();

    const credential = `Basic ${Buffer.from('proxyuser:sup3rs3cret').toString('base64')}`;
    expect(messagesOfType(timeline, 'requestHeader')).toContain(`Proxy-Authorization: ${'*'.repeat(credential.length)}`);
    expect(timeline.map((entry) => entry.message).join('\n')).not.toContain('sup3rs3cret');
  });

  it('logs the connection the request was sent over', async () => {
    const timeline: NetworkLogEntry[] = [];
    const instance = createAxiosInstance({ timeline });

    const response = await instance.request({ url: `${baseUrl}/ping`, method: 'get' });
    (response.data as Readable).resume();

    const infoMessages = messagesOfType(timeline, 'info');
    expect(infoMessages).toContainEqual(expect.stringMatching(/^Trying 127\.0\.0\.1:\d+\.\.\.$/));
    expect(infoMessages).toContainEqual(expect.stringMatching(/^Connected to 127\.0\.0\.1 \(127\.0\.0\.1\) port \d+$/));
    // The connection is established after the request is described and before the response arrives.
    expect(typesOf(timeline).lastIndexOf('requestHeader')).toBeLessThan(
      timeline.findIndex((entry) => entry.message?.startsWith('Trying '))
    );
    expect(timeline.findIndex((entry) => entry.message?.startsWith('Connected to '))).toBeLessThan(
      typesOf(timeline).indexOf('response')
    );
  });
});

describe('multipart file stream lifecycle', () => {
  const withFile = async (run: (directory: string, file: string) => Promise<void>) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-multipart-'));
    const file = join(directory, 'upload.txt');
    try {
      await writeFile(file, 'multipart payload');
      await run(directory, file);
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };

  it.each(['invalid', 'timeout', 'cancel'] as const)('closes file parts after pre-dispatch %s', async (mode) => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs, 'createReadStream');
      const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      let form: ReturnType<typeof createFormData> | undefined;
      let instance: ReturnType<typeof createAxiosInstance> | undefined;
      try {
        form = createFormData([{ name: 'upload', type: 'file', value: [file] }], directory);
        expect(open).toHaveBeenCalledTimes(1);
        const stream = open.mock.results[0].value as fs.ReadStream;
        instance = createAxiosInstance(mode === 'invalid'
          ? { proxyMode: 'on', proxyConfig: {} }
          : { proxyMode: 'system', timeout: mode === 'timeout' ? 100 : 0 });
        const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
        const pending = instance.request({
          url: 'http://example.test/upload', method: 'post', data: form,
          headers: form.getHeaders(), signal: controller.signal, adapter
        });
        const failure = mode === 'invalid'
          ? expect(pending).rejects.toThrow('Invalid proxy configuration')
          : expect(pending).rejects.toMatchObject({
              code: mode === 'timeout' ? AxiosError.ECONNABORTED : AxiosError.ERR_CANCELED
            });
        if (mode === 'cancel') {
          await Promise.all([
            failure,
            vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(1)).then(() => controller.abort())
          ]);
        } else {
          await failure;
        }
        expect(adapter).not.toHaveBeenCalled();
        instance.dispose();
        await vi.waitFor(() => expect(stream.closed).toBe(true));
        expect(stream.destroyed).toBe(true);
      } finally {
        controller.abort();
        instance?.dispose();
        releaseFormData(form);
        open.mockRestore();
        discovery.mockRestore();
      }
    });
  });

  it('closes earlier file parts if multipart construction fails', async () => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs, 'createReadStream');
      try {
        expect(() => createFormData([
          { name: 'upload', type: 'file', value: [file, '../outside.txt'] }
        ], directory)).toThrow('resolves outside the collection directory');
        expect(open).toHaveBeenCalledTimes(1);
        const stream = open.mock.results[0].value as fs.ReadStream;
        await vi.waitFor(() => expect(stream.closed).toBe(true));
      } finally {
        open.mockRestore();
      }
    });
  });

  it.each(['complete', 'cancel', 'timeout', 'http-error', 'http-error-cancel', 'http-error-timeout', 'preserve-200-cancel', 'preserve-400-timeout', 'partial-200-timeout', 'partial-400-timeout', 'partial-200-reset', 'partial-400-reset'] as const)('handles an early response while multipart upload is pending (%s)', async (mode) => {
    await withFile(async (directory, file) => {
      // Larger than the TCP buffering limit, so pausing the server guarantees
      // backpressure while the small response travels in the opposite direction.
      const payloadSize = 16 * 1024 * 1024;
      await writeFile(file, Buffer.alloc(payloadSize, 97));
      const partial = mode.startsWith('partial-');
      const expectedStatus = mode.startsWith('http-error') || mode.includes('-400-') ? 400 : 200;
      let incoming: http.IncomingMessage | undefined;
      let received = 0;
      let complete = false;
      const local = http.createServer((req, res) => {
        incoming = req;
        req.once('data', (chunk) => {
          received += chunk.length;
          req.pause();
          req.on('data', (chunk) => { received += chunk.length; });
          req.on('end', () => { complete = true; });
          res.writeHead(expectedStatus, { 'Content-Length': partial ? 4 : 2, Connection: 'keep-alive' });
          if (partial) {
            res.write('ok');
          } else {
            res.end('ok');
          }
        });
      });
      const controller = new AbortController();
      let instance: ReturnType<typeof createAxiosInstance> | undefined;
      let form: ReturnType<typeof createFormData> | undefined;
      try {
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        form = createFormData([{ name: 'upload', type: 'file', value: [file] }], directory);
        const config = {
          url: 'http://127.0.0.1:' + (local.address() as { port: number }).port,
          method: 'post', data: form, headers: form.getHeaders(), signal: controller.signal
        };
        const options = { proxyMode: 'off' as const, timeout: mode.endsWith('timeout') ? 2000 : 10000 };
        instance = createAxiosInstance(options);
        const pending = instance.request(config);
        if (expectedStatus === 400) {
          await expect(pending).rejects.toMatchObject({ response: { status: 400 } });
        }
        const response = expectedStatus === 400
          ? await pending.catch((error: AxiosError) => error.response!)
          : await pending;
        expect(response.status).toBe(expectedStatus);
        if (partial) {
          expect(response.request.writableFinished).toBe(false);
          const reading = readResponseBody(response.data as Readable, response.request);
          const failure = expect(reading).rejects.toMatchObject({
            code: mode.endsWith('timeout') ? AxiosError.ECONNABORTED : 'ECONNRESET'
          });
          if (mode.endsWith('reset')) {
            incoming!.destroy();
          }
          await failure;

          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of response.data as Readable) {
          chunks.push(Buffer.from(chunk));
        }
        expect(Buffer.concat(chunks).toString()).toBe('ok');
        expect(response.request.writableFinished).toBe(false);
        expect(complete).toBe(false);

        if (mode.startsWith('preserve-')) {
          const timeline: NetworkLogEntry[] = [];
          const pending = waitForResponseUpload(response.request, controller.signal, timeline);
          if (mode.endsWith('cancel')) {
            controller.abort();
          }
          await pending;
          expect(response.status).toBe(expectedStatus);
          expect(Buffer.concat(chunks).toString()).toBe('ok');
          expect(timeline).toContainEqual(expect.objectContaining({
            type: mode.endsWith('cancel') ? 'info' : 'error',
            message: expect.stringMatching(mode.endsWith('cancel') ? /cancelled/i : /timeout/i)
          }));

          return;
        }
        const outgoing = waitForOutgoingRequest(response.request, controller.signal);
        if (mode === 'complete' || mode === 'http-error') {
          incoming!.resume();
          await outgoing;
          await vi.waitFor(() => expect(complete).toBe(true), { timeout: 5000 });
          expect(received).toBe(Number(incoming!.headers['content-length']));
          expect(received).toBeGreaterThan(payloadSize);
          expect(response.request.writableFinished).toBe(true);
        } else if (mode.endsWith('cancel')) {
          const assertion = expect(outgoing).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
          controller.abort();
          await assertion;
        } else {
          await expect(outgoing).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
        }
      } finally {
        controller.abort();
        instance?.dispose();
        releaseFormData(form);
        incoming?.destroy();
        local.closeAllConnections?.();
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    });
  }, 15000);

  it.each([false, true])('releases original and recreated parts after a 307 redirect (fails=%s)', async (fails) => {
    await withFile(async (directory, file) => {
      const bodies: string[] = [];
      const local = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          bodies.push(Buffer.concat(chunks).toString());
          if (req.url === '/start') {
            res.writeHead(307, { Location: '/next', 'Content-Length': 0 });
          }
          res.end(req.url === '/start' ? undefined : 'ok');
        });
      });
      const open = vi.spyOn(fs, 'createReadStream');
      const route = vi.spyOn(proxyUtils, 'resolveProxyRoute');
      let form: ReturnType<typeof createFormData> | undefined;
      let instance: ReturnType<typeof createAxiosInstance> | undefined;
      try {
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        if (fails) {
          route.mockResolvedValueOnce({ kind: 'direct' }).mockRejectedValueOnce(new Error('redirect routing failed'));
        }
        const fields = [{ name: 'upload', type: 'file', value: [file] }];
        form = createFormData(fields, directory);
        instance = createAxiosInstance({ proxyMode: 'off', collectionPath: directory });
        const config = {
          url: 'http://127.0.0.1:' + (local.address() as { port: number }).port + '/start',
          method: 'post', data: form, headers: form.getHeaders(),
          _originalMultipartData: fields, collectionPath: directory
        };
        if (fails) {
          await expect(instance.request(config)).rejects.toThrow('redirect routing failed');
        } else {
          const response = await instance.request(config);
          const chunks: Buffer[] = [];
          for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
          expect(Buffer.concat(chunks).toString()).toBe('ok');
        }
        expect(bodies).toHaveLength(fails ? 1 : 2);
        for (const body of bodies) expect(body).toContain('multipart payload');
        expect(open).toHaveBeenCalledTimes(2);
        instance.dispose();
        const streams = open.mock.results.map((result) => result.value as fs.ReadStream);
        await vi.waitFor(() => expect(streams.every((stream) => stream.closed)).toBe(true));
      } finally {
        instance?.dispose();
        releaseFormData(form);
        open.mockRestore();
        route.mockRestore();
        local.closeAllConnections?.();
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    });
  });
});
