import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AxiosAdapter, AxiosError, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import http from 'http';
import https from 'https';
import net from 'net';
import fs from 'fs';
import FormData from 'form-data';
import { mkdtemp, rename, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import tls from 'tls';
import { gzipSync } from 'zlib';
import { format } from 'util';
import { once } from 'events';
import { proxyTestTls, destinationTestTls } from './proxy-test-tls.fixture';
import { PassThrough, type Readable } from 'stream';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { NetworkLogEntry } from '@bruno-types';
import { createAxiosInstance } from './axios-instance';
import { MAX_TIMER_DELAY_MS, readResponseBody, reserveLocalReadSlot, waitForOutgoingRequest, waitForResponseUpload } from './request-lifecycle';
import * as proxyUtils from './proxy-utils';
import * as lifecycle from './request-lifecycle';
import { discoverSystemProxy } from './system-proxy-discovery';

vi.mock('./system-proxy-discovery', () => ({
  discoverSystemProxy: vi.fn(async () => ({}))
}));
import { prepareRequest } from './prepare-request';
import { createFormData, measureMultipartFiles, releaseFormData } from '../../utils/form-data';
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
      if (local.listening) {
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    }
  }, 8000);

  it('follows a redirect even when its discarded compressed body is invalid', async () => {
    const local = http.createServer((req, res) => {
      if (req.url === '/start') {
        const body = Buffer.from('not a gzip stream');
        res.writeHead(302, { Location: '/next', 'Content-Encoding': 'gzip', 'Content-Length': body.length });
        res.end(body);
      } else {
        res.end('ok');
      }
    });
    const instance = createAxiosInstance({ proxyMode: 'off' });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const response = await instance.get('http://127.0.0.1:' + (local.address() as net.AddressInfo).port + '/start', { timeout: 2000 });
      expect((await readResponseBody(response.data, response.request)).toString()).toBe('ok');
    } finally {
      instance.dispose();
      local.closeAllConnections?.();
      if (local.listening) {
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    }
  });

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
      if (req.url?.startsWith('/compressed/')) {
        res.writeHead(Number(req.url.split('/').pop()), { 'Content-Encoding': 'gzip' });
        res.end(gzipSync('\uFEFFpong'));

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
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 2000 });
    const defaultAgent = instance.defaults.httpsAgent as https.Agent;
    const destroy = vi.spyOn(http.Agent.prototype, 'destroy');
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const origin = 'http://127.0.0.1:' + (local.address() as { port: number }).port;
      const response = await instance.get(origin + '/redirect');
      const agent = response.config.httpAgent as http.Agent;
      expect((await readResponseBody(response.data, response.request)).toString()).toBe('body');
      expect(destroy.mock.contexts).not.toContain(agent);
      expect(destroy.mock.contexts).not.toContain(defaultAgent);
      instance.dispose();
      expect(destroy.mock.contexts.filter((context) => context === agent)).toHaveLength(1);
      expect(destroy.mock.contexts.filter((context) => context === defaultAgent)).toHaveLength(1);
      await vi.waitFor(() => expect(connections.size).toBe(0));
    } finally {
      instance.dispose();
      destroy.mockRestore();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it.each(['http', 'https'])('preserves agent: false on explicit direct %s requests', async (scheme) => {
    const secure = scheme === 'https';
    const reply = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end('ok');
    const local = secure ? https.createServer(proxyTestTls, reply) : http.createServer(reply);
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 3000, httpsAgentOptions: { rejectUnauthorized: false } });
    const managed = vi.spyOn(secure ? https : http, 'request');
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const url = scheme + '://127.0.0.1:' + (local.address() as net.AddressInfo).port;
      const send = async (override = false) => {
        const response = await instance.get(url, override ? { [scheme + 'Agent']: false } : {});
        expect((await readResponseBody(response.data, response.request)).toString()).toBe('ok');

        return response.request.socket;
      };
      const pooled = await send();
      const first = await send(true);
      const second = await send(true);
      expect(new Set([pooled, first, second]).size).toBe(3);
      expect(await send()).toBe(pooled);
      expect(managed).not.toHaveBeenCalled();
    } finally {
      managed.mockRestore();
      instance.dispose();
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
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 2000 });
    const destroy = vi.spyOn(http.Agent.prototype, 'destroy');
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
      expect((await readResponseBody(response.data, response.request)).toString()).toBe('body');
      await waitForResponseUpload(response.request, undefined);
      const agent = response.config.httpAgent as http.Agent;
      expect(destroy.mock.contexts).not.toContain(agent);
      instance.dispose();
      expect(destroy.mock.contexts).toContain(agent);
      await vi.waitFor(() => expect(connections.size).toBe(0));
    } finally {
      instance.dispose();
      destroy.mockRestore();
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

  it('does not append an extra ampersand to an empty query', async () => {
    const local = http.createServer((req, res) => res.end(req.url));
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 2000 });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const url = 'http://127.0.0.1:' + (local.address() as net.AddressInfo).port + '/path?';
      const response = await instance.get(url, { params: { q: 'one' } });
      expect((await readResponseBody(response.data, response.request)).toString()).toBe('/path?q=one');
    } finally {
      instance.dispose();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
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

  it('refreshes an environment-only snapshot on a redirect', async () => {
    const names = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
    for (const name of process.platform === 'win32' ? names : [...names, ...names.map((name) => name.toUpperCase())]) {
      vi.stubEnv(name, '');
    }
    const discovery = vi.mocked(discoverSystemProxy).mockClear()
      .mockResolvedValueOnce({ http_proxy: 'http://proxy.test:8080', source: 'environment' })
      .mockResolvedValueOnce({ https_proxy: 'http://next-proxy.test:8080', source: 'system' });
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
      vi.unstubAllEnvs();
    }
  });

  it('does not consume a new request redirect allowance after failed discovery on a previous chain', async () => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('discovery failed'))
      .mockResolvedValue({});
    const instance = createAxiosInstance({ proxyMode: 'system', requestMaxRedirects: 1 });
    const first = vi.fn(createStubAdapter([{ status: 302, headers: { location: 'http://failed.test/next' } }]));
    const second = vi.fn(createStubAdapter([{ status: 302, headers: { location: 'http://second.test/next' } }, { status: 200 }]));
    try {
      await expect(instance.get('http://first.test/', { adapter: first })).rejects.toThrow('discovery failed');
      await expect(instance.get('http://second.test/', { adapter: second })).resolves.toMatchObject({ status: 200 });
      expect(second).toHaveBeenCalledTimes(2);
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it('does not restart an expired preparation deadline at dispatch', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 100 });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      const config = { adapter, initialDeadline: { expiresAt: performance.now() - 1, timeout: 100 } };
      await expect(instance.get('http://example.test/', config)).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      instance.dispose();
    }
  });

  it.each([true, false])('strips proxy credentials from the first host-managed request (auto=%s)', async (autoDetect) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ autoDetect });
    const instance = createAxiosInstance({ proxyMode: 'system', timeout: 3000 });
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end('ok');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const response = await instance.get('http://127.0.0.1:' + (server.address() as net.AddressInfo).port, {
        headers: { 'pRoXy-AuThOrIzAtIoN': 'Basic proxy', Authorization: 'Bearer destination' }
      });
      for await (const _chunk of response.data as Readable) {
        // Consume the response before disposing the host transport.
      }
      expect(seen).toHaveLength(1);
      expect(seen[0]['proxy-authorization']).toBeUndefined();
      expect(seen[0].authorization).toBe('Bearer destination');
    } finally {
      instance.dispose();
      discovery.mockRestore();
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it.each(['service.test:443', 'https://service.test:443'])('matches KDE %s only for an explicit port', async (no_proxy) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({
      https_proxy: 'http://proxy.test:3128', no_proxy, kdeBypass: 'exclude'
    });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }, { status: 200 }]));
    try {
      await instance.get('https://service.test/path:443?port=:443', { adapter });
      await instance.get('https://service.test:443/', { adapter });
      expect(adapter.mock.calls[0][0].httpsAgent.proxy.hostname).toBe('proxy.test');
      expect(adapter.mock.calls[1][0].httpsAgent.proxy).toBeUndefined();
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it.each(['exclude', 'only'] as const)('keeps explicit default ports only across redirects inheriting the authority (KDE %s)', async (kdeBypass) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({
      https_proxy: 'http://proxy.test:3128', no_proxy: 'service.test:443,other.test:443', kdeBypass
    });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([
      { status: 302, headers: { location: '/next' } },
      { status: 302, headers: { location: '?key=:443' } },
      { status: 302, headers: { location: '//service.test/implicit' } },
      { status: 302, headers: { location: '//other.test:443/explicit' } },
      { status: 302, headers: { location: 'https://other.test/implicit' } },
      { status: 200 }
    ]));
    try {
      await instance.get('https://service.test:443/start', { adapter });
      const matched = kdeBypass === 'only';
      expect(adapter.mock.calls.map(([config]) => Boolean(config.httpsAgent.proxy)))
        .toEqual([matched, matched, matched, !matched, matched, !matched]);
      expect(adapter.mock.calls[1][0].url).toBe('https://service.test:443/next');
      expect(adapter.mock.calls[2][0].url).toBe('https://service.test:443/next?key=:443');
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it.each(['exclude', 'only'] as const)('distinguishes path whitespace from URL controls on a KDE %s redirect', async (kdeBypass) => {
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({
      https_proxy: 'http://proxy.test:3128', no_proxy: 'service.test:443,other.test:443', kdeBypass
    });
    const instance = createAxiosInstance({ proxyMode: 'system' });
    const adapter = vi.fn(createStubAdapter([
      { status: 302, headers: { location: '\u00a0//other.test:443/path' } },
      { status: 302, headers: { location: '\u0001//oth\ter.test:443\u0020' } },
      { status: 302, headers: { location: '\u00a0//service.test/path' } },
      { status: 200 }
    ]));
    try {
      await instance.get('https://service.test/start', { adapter });
      const matched = kdeBypass === 'only';
      expect(adapter.mock.calls.map(([config]) => Boolean(config.httpsAgent.proxy))).toEqual([!matched, !matched, matched, matched]);
      expect(adapter.mock.calls[1][0].url).toBe('https://service.test/%C2%A0//other.test:443/path');
      expect(adapter.mock.calls[2][0].url).toBe('https://other.test:443/');
      expect(adapter.mock.calls[3][0].url).toBe('https://other.test:443/%C2%A0//service.test/path');
    } finally {
      instance.dispose();
      discovery.mockRestore();
    }
  });

  it.each(['http:/service.test:80/next', 'http:service.test:80/next', 'http://service.test:80/next'])(
    'retains a written default port in a cross-scheme redirect to %s', async (location) => {
      const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({
        http_proxy: 'http://proxy.test:3128', no_proxy: 'service.test:80', kdeBypass: 'only'
      });
      const instance = createAxiosInstance({ proxyMode: 'system' });
      const adapter = vi.fn(createStubAdapter([{ status: 302, headers: { location } }, { status: 200 }]));
      try {
        await instance.get('https://initial.test/', { adapter });
        expect(adapter.mock.calls[1][0].url).toBe('http://service.test:80/next');
        expect(adapter.mock.calls[1][0].httpAgent.proxy.hostname).toBe('proxy.test');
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

  it.each(['off', 'on', 'system'] as const)('delegates path-only socket requests to the adapter in %s mode', async (proxyMode) => {
    const instance = createAxiosInstance({ proxyMode });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig');
    try {
      const socketPath = join(tmpdir(), 'bruno-test.sock');
      await instance.get('/health', { socketPath, adapter });
      expect(adapter.mock.calls[0][0]).toMatchObject({ url: '/health', socketPath });
      expect(discovery).not.toHaveBeenCalled();
    } finally {
      discovery.mockRestore();
      instance.dispose();
    }
  });

  it('uses the caller HTTPS agent and its private CA on an explicit direct route', async () => {
    const local = https.createServer(proxyTestTls, (_req, res) => res.end('trusted'));
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const httpsAgent = new https.Agent({ ca: proxyTestTls.cert });
    const destroy = vi.spyOn(httpsAgent, 'destroy');
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const response = await instance.get('https://127.0.0.1:' + (local.address() as net.AddressInfo).port, {
        httpsAgent, responseType: 'text'
      });
      expect(response.data).toBe('trusted');
      expect(response.config.httpsAgent).toBe(httpsAgent);
      instance.dispose();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      instance.dispose();
      httpsAgent.destroy();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it('preserves a caller-supplied transport in off mode without a timeline', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const transport = { request: vi.fn() };
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      const httpAgent = new http.Agent();
      const httpsAgent = new https.Agent();
      try {
        await instance.get('http://example.test/', { transport, adapter, httpAgent, httpsAgent });
        expect(adapter.mock.calls[0][0].transport.request).toBe(transport.request);
        expect(adapter.mock.calls[0][0].httpAgent).toBe(httpAgent);
        expect(adapter.mock.calls[0][0].httpsAgent).toBe(httpsAgent);
      } finally {
        httpAgent.destroy();
        httpsAgent.destroy();
      }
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

  it('keeps the existing per-hop timeout for a followed redirect', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const instance = createAxiosInstance({ proxyMode: 'off', timeout: 100 });
    const respond = createStubAdapter([{ status: 302, headers: { location: '/next' } }, { status: 200 }]);
    let elapsed = 0;
    const adapter: AxiosAdapter = (config) => {
      elapsed += 75;
      clock.mockReturnValue(elapsed);

      return respond(config);
    };
    try {
      await expect(instance.get(baseUrl + '/start', { adapter })).resolves.toMatchObject({ status: 200 });
      expect(elapsed).toBe(150);
    } finally {
      clock.mockRestore();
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

  it('enforces long deadlines even if a custom adapter never starts the managed transport', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const instance = createAxiosInstance({ timeout: MAX_TIMER_DELAY_MS + 100 });
    const adapter = vi.fn(() => new Promise<AxiosResponse>(() => {}));
    try {
      const request = instance.get(baseUrl, { adapter });
      let settled = false;
      const result = request.catch((error) => error).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(adapter).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(true);
      await expect(result).resolves.toMatchObject({ code: AxiosError.ECONNABORTED });
    } finally {
      instance.dispose();
      vi.useRealTimers();
    }
  });

  it('aborts a signal-aware custom adapter on timeout without masking the timeout error', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const caller = new AbortController();
    const instance = createAxiosInstance({ timeout: 100 });
    let adapterSignal: InternalAxiosRequestConfig['signal'];
    const adapter = vi.fn((config: InternalAxiosRequestConfig) => {
      adapterSignal = config.signal;

      return new Promise<AxiosResponse>((_resolve, reject) => {
        config.signal?.addEventListener?.('abort', () => reject(new Error('adapter aborted')));
      });
    });
    try {
      const result = instance.get(baseUrl, { adapter, signal: caller.signal });
      const assertion = expect(result).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter).toHaveBeenCalledOnce();
      expect(adapterSignal).not.toBe(caller.signal);
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(adapterSignal?.aborted).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    } finally {
      caller.abort();
      instance.dispose();
      vi.useRealTimers();
    }
  });

  it('does not invoke an adapter if scheduling consumes the remaining deadline', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const originalSchedule = lifecycle.scheduleRequestDeadline;
    const schedule = vi.spyOn(lifecycle, 'scheduleRequestDeadline').mockImplementation((deadline, expire) => {
      clock.mockReturnValue(deadline.expiresAt);

      return originalSchedule(deadline, expire);
    });
    const instance = createAxiosInstance({ timeout: 100 });
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    try {
      await expect(instance.get(baseUrl, { adapter })).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(schedule).toHaveBeenCalledOnce();
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      schedule.mockRestore();
      clock.mockRestore();
      instance.dispose();
    }
  });

  it.each([true, false])('settles on caller cancellation and aborts the private adapter signal (cooperative=%s)', async (cooperative) => {
    const caller = new AbortController();
    const instance = createAxiosInstance({ timeout: 10000 });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let finish: (() => void) | undefined;
    const body = new PassThrough();
    let adapterSignal: InternalAxiosRequestConfig['signal'];
    const adapter = (config: InternalAxiosRequestConfig) => {
      adapterSignal = config.signal;

      return new Promise<AxiosResponse>((resolve, reject) => {
        if (cooperative) {
          config.signal?.addEventListener?.('abort', () => reject(new Error('adapter aborted')));
        }
        finish = () => resolve({ status: 200, statusText: 'OK', headers: {}, config, data: body });
        started();
      });
    };
    try {
      const result = instance.get(baseUrl, { adapter, signal: caller.signal });
      const stalled = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Custom adapter startup or cancellation stalled')), 3000);
      });
      await Promise.race([ready, stalled, result.then(() => { throw new Error('Unexpected early response'); })]);
      caller.abort();
      await expect(Promise.race([result, stalled])).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      expect(adapterSignal?.aborted).toBe(true);
      if (!cooperative) {
        finish!();
        await vi.waitFor(() => expect(body.destroyed).toBe(true));
      }
    } finally {
      clearTimeout(watchdog);
      caller.abort();
      finish?.();
      body.destroy();
      instance.dispose();
    }
  });

  it.each([false, true])('rejects a late custom adapter fulfillment before the timer runs (stream=%s)', async (streamed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const instance = createAxiosInstance({ timeout: 100 });
    const stream = new PassThrough();
    try {
      const adapter = createStubAdapter([{ status: 200, data: streamed ? stream : 'late' }]);
      await expect(instance.get(baseUrl, { adapter: async (config) => {
        clock.mockReturnValue(101);

        return adapter(config);
      } })).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      if (streamed) {
        expect(stream.destroyed).toBe(true);
      }
    } finally {
      clock.mockRestore();
      stream.destroy();
      instance.dispose();
    }
  });

  it.each([200, 400])('rejects a buffered %i that finishes decoding after its deadline', async (status) => {
    const timeout = MAX_TIMER_DELAY_MS + 1;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const record = lifecycle.recordResponseCompletion;
    const raw = vi.spyOn(lifecycle, 'recordResponseCompletion').mockImplementation((request, deadline) => {
      record(request, deadline);
      clock.mockReturnValue(timeout + 1);
    });
    const instance = createAxiosInstance({ timeout, proxyMode: 'off' });
    try {
      await expect(instance.get(baseUrl + '/compressed/' + status, { responseType: 'arraybuffer' }))
        .rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(raw).toHaveBeenCalledOnce();
    } finally {
      raw.mockRestore();
      clock.mockRestore();
      instance.dispose();
    }
  });

  it.each(['arraybuffer', 'text'] as const)('follows buffered redirects without decoding discarded bodies (%s)', async (responseType) => {
    let hits = 0;
    const local = http.createServer((req, res) => {
      hits++;
      if (req.url === '/redirect') {
        res.writeHead(307, { Location: '/target', 'Content-Encoding': 'gzip' });
        res.end('not gzip');
      } else {
        res.end('target');
      }
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    const url = 'http://127.0.0.1:' + (local.address() as { port: number }).port;
    const instance = createAxiosInstance({ timeout: 2000 });
    try {
      const response = await instance.post(url + '/redirect', 'payload', { responseType });
      expect(response.status).toBe(200);
      expect(String(response.data)).toBe('target');
      expect(hits).toBe(2);
    } finally {
      instance.dispose();
      local.closeAllConnections?.();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it('preserves buffered data, HTTP errors and size limits after decompression', async () => {
    const instance = createAxiosInstance({ timeout: 5000, proxyMode: 'off' });
    try {
      await expect(instance.get(baseUrl + '/compressed/200', { responseType: 'text' }))
        .resolves.toMatchObject({ data: 'pong', config: { responseType: 'text' } });
      await expect(instance.get(baseUrl + '/compressed/400', { responseType: 'arraybuffer' }))
        .rejects.toMatchObject({ response: { status: 400, data: Buffer.from('\uFEFFpong'), config: { responseType: 'arraybuffer' } } });
      await expect(instance.get(baseUrl + '/compressed/200', { responseType: 'text', maxContentLength: 2 }))
        .rejects.toMatchObject({ code: AxiosError.ERR_BAD_RESPONSE });
    } finally {
      instance.dispose();
    }
  });

  it.each([200, 400])('retains the custom adapter deadline through a %i response body', async (status) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const instance = createAxiosInstance({ timeout: 100 });
    const stream = new PassThrough();
    try {
      let adapterSignal: InternalAxiosRequestConfig['signal'];
      const adapter = createStubAdapter([{ status, data: stream }]);
      const pending = instance.get(baseUrl, { adapter: (config) => {
        adapterSignal = config.signal;

        return adapter(config);
      } });
      const response = status === 400
        ? await pending.catch((error: AxiosError) => error.response!)
        : await pending;
      await vi.advanceTimersByTimeAsync(99);
      expect(stream.destroyed).toBe(false);
      const body = readResponseBody(response.data, response.request);
      const assertion = expect(body).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(stream.destroyed).toBe(true);
      expect(adapterSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stream.destroy();
      instance.dispose();
      vi.useRealTimers();
    }
  });

  it('expires a custom adapter body before a consumer starts reading it', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const instance = createAxiosInstance({ timeout: 100 });
    const stream = new PassThrough();
    try {
      const response = await instance.get(baseUrl, { adapter: createStubAdapter([{ data: stream }]) });
      await vi.advanceTimersByTimeAsync(100);
      expect(stream.destroyed).toBe(true);
      await expect(readResponseBody(response.data, response.request)).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
    } finally {
      stream.destroy();
      instance.dispose();
      vi.useRealTimers();
    }
  });

  it('clears the custom adapter deadline when its body completes', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const instance = createAxiosInstance({ timeout: 100 });
    const stream = new PassThrough();
    try {
      const response = await instance.get(baseUrl, { adapter: createStubAdapter([{ data: stream }]) });
      stream.end('complete');
      await expect(readResponseBody(response.data, response.request)).resolves.toEqual(Buffer.from('complete'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stream.destroy();
      instance.dispose();
      vi.useRealTimers();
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
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        timeout: 3000,
        proxyMode: 'on',
        proxyConfig: { hostname: '127.0.0.1', port: (proxy.address() as { port: number }).port }
      });
      for (const headers of [{ Host: 'virtual.example' }, {}]) {
        const response = await instance.request({ url: 'http://192.0.2.10:8080/ping', params: { q: 'one' }, headers });
        const body = await readResponseBody(response.data, response.request);
        expect(JSON.parse(body.toString())).toEqual({
          target: 'http://192.0.2.10:8080/ping?q=one',
          host: headers.Host || '192.0.2.10:8080'
        });
      }
    } finally {
      instance?.dispose();
      proxy.closeAllConnections?.();
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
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

  it('enforces a long managed deadline without a socket or an Axios timer', async () => {
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const agent = new http.Agent();
    const create = vi.spyOn(agent, 'createSocket').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const pending = instance.get('http://target.test', {
        httpAgent: agent, timeout: MAX_TIMER_DELAY_MS + 100, timeoutErrorMessage: 'long deadline',
        transitional: { clarifyTimeoutError: true }
      });
      const failure = expect(pending).rejects.toMatchObject({ code: AxiosError.ETIMEDOUT, message: 'long deadline' });
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(create).toHaveBeenCalledOnce();
      const [request, , settle] = create.mock.calls[0];
      expect(request.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await failure;
      expect(request.destroyed).toBe(true);
      settle(new Error('late agent failure'));
    } finally {
      vi.useRealTimers();
      create.mockRestore();
      agent.destroy();
      instance.dispose();
    }
  });

  it.each(['http', 'https'] as const)('enforces the request deadline while a caller-owned proxy agent waits for CONNECT (%s)', async (scheme) => {
    let received!: () => void;
    const handshake = new Promise<void>((resolve) => { received = resolve; });
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('data', received);
      socket.on('error', () => undefined);
    });
    const instance = createAxiosInstance({ proxyMode: 'off' });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const agent = new HttpsProxyAgent('http://127.0.0.1:' + (proxy.address() as net.AddressInfo).port);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      const guard = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Caller-owned CONNECT did not settle')), 3000);
      });
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      const failure = expect(instance.get(scheme + '://target.test', { [scheme + 'Agent']: agent, timeout: 500, signal: controller.signal }))
        .rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.race([guard, Promise.all([failure, handshake.then(() => vi.advanceTimersByTimeAsync(500))])]);
    } finally {
      vi.useRealTimers();
      clearTimeout(watchdog);
      controller.abort();
      instance.dispose();
      agent.destroy();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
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
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const guard = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Proxy handshake did not settle and close')), 4000);
      });
      if (mode === 'timeout') {
        vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      }
      const timeline: NetworkLogEntry[] = [];
      instance = createAxiosInstance({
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
          connectReceived.then(async () => {
            if (mode === 'cancel') {
              controller.abort();
            } else {
              await vi.advanceTimersByTimeAsync(1000);
            }
          })
        ]),
        guard
      ]);
      expect(timeline.filter((entry) => entry.message?.startsWith('Trying '))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      clearTimeout(watchdog);
      controller.abort();
      instance?.dispose();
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
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 6000);

  it.each([
    ['http', 407, '12', 'partial'],
    ['https', 407, '12', 'partial'],
    ['http', 302, '0', ''],
    ['https', 302, '0', '']
  ] as const)('isolates rejected CONNECT over %s (HTTP %i)', async (protocol, status, length, body) => {
    const sockets = new Set<net.Socket>();
    let instance: ReturnType<typeof createAxiosInstance> | undefined;
    let closed!: () => void;
    const peerClosed = new Promise<void>((resolve) => { closed = resolve; });
    const received: Buffer[] = [];
    const accept = (socket: net.Socket) => {
      socket.on('error', () => undefined);
      socket.once('close', closed);
      socket.on('data', (chunk: Buffer) => received.push(chunk));
      socket.once('data', () => {
        socket.write('HTTP/1.1 ' + status + ' Proxy Rejection\r\nContent-Length: ' + length +
          '\r\nLocation: https://redirect.invalid/\r\nSet-Cookie: rejected-connect=unexpected; Path=/\r\n\r\n' + body);
      });
    };
    const proxy = protocol === 'https' ? tls.createServer(proxyTestTls, accept) : net.createServer(accept);
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      instance = createAxiosInstance({
        proxyMode: 'on',
        proxyConfig: { protocol, hostname: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port },
        httpsAgentOptions: { rejectUnauthorized: false }
      });
      const target = 'https://192.0.2.10/';
      await cookieJar.removeAllCookies();
      await expect(instance.get(target, { timeout: 2000, headers: { Authorization: 'Bearer destination-only' } }))
        .rejects.toMatchObject({ code: 'EPROXYCONNECT', message: 'Proxy CONNECT rejected (HTTP ' + status + ')' });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([peerClosed, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Rejected CONNECT socket remained open')), 1000);
        })]);
      } finally {
        clearTimeout(timer);
      }
      expect(cookieJar.getCookieStringSync(target)).not.toContain('rejected-connect=');
      const wire = Buffer.concat(received).toString('latin1');
      expect(wire.match(/CONNECT /g)).toHaveLength(1);
      expect(wire).not.toContain('destination-only');
    } finally {
      instance?.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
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

  it.each([['http', 200], ['http', 201], ['http', 103], ['socks5h', 200]] as const)('verifies the TLS destination rather than the %s proxy identity (CONNECT %i)', async (protocol, status) => {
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
        relay(socket as net.Socket, status === 103
          ? 'HTTP/1.1 103 Early Hints\r\nLink: </test>\r\n\r\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 Connection Established\r\n\r\n'
          : 'HTTP/1.1 ' + status + ' Connection Established\r\n\r\n', head));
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

  it('does not send a request through a direct route when manual proxy configuration is malformed', async () => {
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    await expect(createAxiosInstance({ proxyMode: 'on', proxyConfig: { hostname: 'invalid/host' } }).request({
      url: 'http://example.test', adapter
    })).rejects.toThrow('Invalid proxy configuration');
    expect(adapter).not.toHaveBeenCalled();
  });

  it('ends a stalled untimed upload after a complete NTLM challenge without retrying', async () => {
    const body = new PassThrough();
    const received = vi.fn();
    const server = http.createServer((_req, res) => {
      received();
      res.writeHead(401, { 'WWW-Authenticate': 'NTLM', 'Content-Length': 0 });
      res.end();
    });
    // The fixture must not close the connection while waiting for the upload.
    server.keepAliveTimeout = 0;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const instance = createAxiosInstance({ proxyMode: 'off', ntlmConfig: { username: 'user', password: 'pass' } });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      body.write('incomplete');
      const pending = instance.post('http://127.0.0.1:' + (server.address() as net.AddressInfo).port, body, { timeout: 0 });
      // Leave cleanup time before the test runner's 10s deadline.
      const guard = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('NTLM upload cleanup stalled')), 8000);
      });
      await expect(Promise.race([pending, guard])).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(received).toHaveBeenCalledOnce();
    } finally {
      clearTimeout(watchdog);
      body.destroy();
      instance.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);

  it('negotiates NTLM after a same-origin redirect before the first challenge', async () => {
    const local = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(302, { Location: '/challenge' });
      } else if (!req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'NTLM' });
      }
      res.end(req.headers.authorization ? 'authenticated' : 'challenge');
    });
    const instance = createAxiosInstance({ proxyMode: 'off', ntlmConfig: { username: 'user', password: 'pass' } });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const response = await instance.get('http://127.0.0.1:' + (local.address() as { port: number }).port);
      const chunks: Buffer[] = [];
      for await (const chunk of response.data as Readable) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe('authenticated');
    } finally {
      instance.dispose();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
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

  it('does not expire a long NTLM retry at the preceding attempt deadline', async () => {
    const sockets = new Set<net.Socket>();
    const timeout = MAX_TIMER_DELAY_MS + 100;
    let attempts = 0;
    let retryStarted!: () => void;
    const retry = new Promise<void>((resolve) => { retryStarted = resolve; });
    let completeRetry: (() => void) | undefined;
    const server = http.createServer((req, res) => {
      attempts++;
      if (!req.headers.authorization) {
        vi.advanceTimersByTime(650);
        res.writeHead(401, { 'WWW-Authenticate': 'NTLM', 'Content-Length': 0 });
        res.end();
      } else {
        completeRetry = () => res.end('ok');
        retryStarted();
      }
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const instance = createAxiosInstance({ proxyMode: 'off', ntlmConfig: { username: 'user', password: 'pass' } });
    const realSetTimeout = setTimeout;
    const realClearTimeout = clearTimeout;
    let guard: ReturnType<typeof setTimeout> | undefined;
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const pending = instance.get('http://127.0.0.1:' + (server.address() as net.AddressInfo).port, { timeout });
      // Observe early rejection while waiting for the retry to arrive.
      const result = pending.then((response) => ({ response }), (error: unknown) => ({ error }));
      const watchdog = new Promise<never>((_, reject) => {
        guard = realSetTimeout(() => reject(new Error('NTLM retry fixture did not settle')), 4000);
      });
      await Promise.race([retry, result.then((value) => { throw new Error('Request settled before retry: ' + String('error' in value ? value.error : value.response.status)); }), watchdog]);
      await vi.advanceTimersByTimeAsync(timeout - 650 + 100);
      completeRetry!();
      const response = await Promise.race([result, watchdog]);
      expect(response).toHaveProperty('response.status', 200);
      if ('response' in response) {
        expect((await Promise.race([readResponseBody(response.response.data, response.response.request), watchdog])).toString()).toBe('ok');
      }
      expect(attempts).toBe(2);
    } finally {
      realClearTimeout(guard);
      instance.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      vi.useRealTimers();
    }
  }, 6000);

  it.each([false, true])('does not retry an incomplete NTLM challenge (malformed=%s)', async (malformed) => {
    const sockets = new Set<net.Socket>();
    let attempts = 0;
    let challengeReceived!: () => void;
    const received = new Promise<void>((resolve) => { challengeReceived = resolve; });
    const server = http.createServer((_req, res) => {
      attempts++;
      res.writeHead(401, { 'WWW-Authenticate': malformed ? 'NTLM ' + 'A'.repeat(64) : 'NTLM', 'Content-Length': 100 });
      res.write('incomplete challenge');
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const instance = createAxiosInstance({
      proxyMode: 'off', ntlmConfig: { username: 'user', password: 'pass' }
    });
    const realSetTimeout = setTimeout;
    const realClearTimeout = clearTimeout;
    // Explicitly observe headers on the client side before advancing the
    // monotonic clock. The watchdog still uses real time.
    const nativeEmit = http.ClientRequest.prototype.emit;
    const emit = vi.spyOn(http.ClientRequest.prototype, 'emit').mockImplementation(function (this: http.ClientRequest, event: string | symbol, ...args: any[]) {
      const result = nativeEmit.call(this, event, ...args);
      if (event === 'response' && args[0]?.statusCode === 401 && args[0]?.headers?.['www-authenticate'] === 'NTLM') {
        challengeReceived();
      }
      return result;
    });
    if (!malformed) {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    }
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      let guard: ReturnType<typeof setTimeout> | undefined;
      const controller = new AbortController();
      try {
        const pending = instance.get('http://127.0.0.1:' + (server.address() as net.AddressInfo).port, {
          timeout: malformed ? 0 : 150, signal: controller.signal
        });
        const assertion = malformed ? expect(pending).rejects.toThrow('Invalid message signature')
          : expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
        const watchdog = new Promise<never>((_, reject) => {
          guard = realSetTimeout(() => reject(new Error('NTLM challenge did not settle after deadline')), 2500);
        });
        if (!malformed) {
          await Promise.race([received, watchdog]);
          await vi.advanceTimersByTimeAsync(150);
        }
        await Promise.race([assertion, watchdog]);
      } finally {
        realClearTimeout(guard);
        controller.abort();
      }
      expect(attempts).toBe(1);
    } finally {
      emit.mockRestore();
      vi.useRealTimers();
      instance.dispose();
      sockets.forEach((socket) => socket.destroy());
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 5000);

  it.each([false, true])('counts pending PAC resolution against the request deadline (digest=%s)', async (digest) => {
    let finishResolution!: (route: proxyUtils.ProxyRoute) => void;
    const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue({ pac_url: 'http://pac.example.com/proxy.pac' });
    const resolution = vi.spyOn(proxyUtils, 'resolveProxyRoute').mockImplementation(() =>
      new Promise((resolve) => { finishResolution = resolve; }));
    const adapter = vi.fn(createStubAdapter([{ status: 200 }]));
    const instance = createAxiosInstance({ proxyMode: 'system', digestConfig: digest ? { username: 'user', password: 'pass' } : undefined });
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const failure = expect(instance.request({ url: 'http://example.com', timeout: 100, adapter }))
        .rejects.toMatchObject({ code: AxiosError.ECONNABORTED, message: 'timeout of 100ms exceeded' });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolution).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      await failure;
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      finishResolution?.({ kind: 'direct' });
      vi.useRealTimers();
      instance.dispose();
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
        const pending = instance.request({ url, method: 'post', data: 'test-body', timeout: 2000, validateStatus: () => true });
        if (url.startsWith('https:')) {
          await expect(pending).rejects.toMatchObject({ code: 'EPROXYCONNECT', message: 'Proxy CONNECT rejected (HTTP 407)' });
        } else {
          const response = await pending;
          (response.data as Readable).resume();
          expect(response.status).toBe(200);
        }
      }
      expect(observed).toEqual([credential, credential]);
      const output = messages.join('\n');
      expect(output).toMatch(/\bhttp-proxy-agent\b[^\n]*Creating new/);
      expect(output).toMatch(/\bhttps-proxy-agent\b[^\n]*Creating new/);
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
      const open = vi.spyOn(fs.promises, 'open');
      const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      let form: ReturnType<typeof createFormData> | undefined;
      let instance: ReturnType<typeof createAxiosInstance> | undefined;
      try {
        form = createFormData([{ name: 'upload', type: 'file', value: [file] }], directory);
        expect(open).not.toHaveBeenCalled();
        instance = createAxiosInstance(mode === 'invalid'
          ? { proxyMode: 'on', proxyConfig: { hostname: 'invalid/host' } }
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
        const part = (form as unknown as { _streams: Array<{ source?: Readable }> })._streams
          .find((entry) => entry?.source instanceof Object && typeof entry.source.destroy === 'function')?.source;
        expect(part).toBeDefined();
        instance.dispose();
        expect(part?.destroyed).toBe(true);
        expect(open).not.toHaveBeenCalled();
      } finally {
        controller.abort();
        instance?.dispose();
        releaseFormData(form);
        open.mockRestore();
        discovery.mockRestore();
      }
    });
  });

  it('prepares owned file parts before dispatch even with explicit Content-Length', async () => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs.promises, 'open');
      const form = createFormData([{ name: 'upload', type: 'file', value: [file] }], directory);
      const instance = createAxiosInstance({ proxyMode: 'off' });
      try {
        const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
          expect(open).toHaveBeenCalledOnce();
          expect(String(config.headers.getContentLength())).toBe('1234');

          return createStubAdapter([{ status: 200 }])(config);
        });
        await instance.request({
          url: 'http://example.test/upload', method: 'post', data: form,
          headers: { ...form.getHeaders(), 'Content-Length': '1234' }, adapter
        });
        expect(adapter).toHaveBeenCalledOnce();
      } finally {
        instance.dispose();
        await releaseFormData(form);
        open.mockRestore();
      }
    });
  });

  it('closes earlier file parts if multipart construction fails', async () => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs.promises, 'open');
      const append = vi.spyOn(FormData.prototype, 'append');
      try {
        expect(() => createFormData([
          { name: 'upload', type: 'file', value: [file, '../outside.txt'] }
        ], directory)).toThrow('resolves outside the collection directory');
        expect(append.mock.calls[0][1]).toMatchObject({ destroyed: true });
        expect(open).not.toHaveBeenCalled();
      } finally {
        append.mockRestore();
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

  it('expires during native adapter preparation before a caller-owned form supplies its length', async () => {
    const form = new FormData();
    form.append('name', 'value');
    let finish: Parameters<FormData['getLength']>[0] | undefined;
    form.getLength = (callback) => { finish = callback; };
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const create = vi.spyOn(http.Agent.prototype, 'createConnection');
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Stalled getLength outlived its deadline')), 2000);
    });
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const response = instance.post('http://127.0.0.1:1', form, { timeout: 100 });
      const failure = expect(response).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await vi.advanceTimersByTimeAsync(0);
      expect(finish).toBeDefined();
      await vi.advanceTimersByTimeAsync(100);
      await Promise.race([guard, failure]);
      finish!(null, form.getLengthSync());
      finish = undefined;
      await vi.advanceTimersByTimeAsync(0);
      expect(create).not.toHaveBeenCalled();
    } finally {
      finish?.(null, form.getLengthSync());
      vi.useRealTimers();
      clearTimeout(watchdog);
      create.mockRestore();
      instance.dispose();
    }
  });

  it.each(['cancel', 'timeout'])('retains the native stat slot after multipart %s and never dispatches late', async (mode) => {
    const form = createFormData([{ name: 'upload', type: 'file', value: ['first.txt', 'second.txt'] }], tmpdir());
    const instance = createAxiosInstance({ proxyMode: 'off' });
    const controller = new AbortController();
    const release = reserveLocalReadSlot();
    let finish!: (stat: fs.Stats) => void;
    const held = new Promise<fs.Stats>((resolve) => { finish = resolve; });
    const close = vi.fn(async () => {});
    const stat = vi.fn(() => held);
    const open = vi.spyOn(fs.promises, 'open').mockResolvedValueOnce({ stat, close } as unknown as fs.promises.FileHandle);
    const create = vi.spyOn(http.Agent.prototype, 'createConnection');
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Stalled stat prevented request settlement')), 2000);
    });
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const pending = instance.post('http://127.0.0.1:1', form, {
        signal: controller.signal, timeout: mode === 'timeout' ? 100 : 0
      });
      const failure = expect(pending).rejects.toMatchObject({
        code: mode === 'timeout' ? AxiosError.ECONNABORTED : AxiosError.ERR_CANCELED
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stat).toHaveBeenCalledOnce();
      if (mode === 'cancel') {
        controller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(100);
      }
      await Promise.race([guard, failure]);
      expect(() => reserveLocalReadSlot()()).toThrow(/busy/);
      finish({ size: 10 } as fs.Stats);
      await vi.advanceTimersByTimeAsync(0);
      reserveLocalReadSlot()();
      expect(close).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      expect(stat).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      finish({ size: 10 } as fs.Stats);
      release();
      vi.useRealTimers();
      clearTimeout(watchdog);
      create.mockRestore();
      open.mockRestore();
      instance.dispose();
    }
  });

  it('keeps native reads available when two multipart uploads are paused between chunks', async () => {
    await withFile(async (directory, file) => {
      await writeFile(file, Buffer.alloc(256 * 1024, 97));
      const forms = Array.from({ length: 2 }, () => createFormData([{ name: 'upload', type: 'file', value: [file] }], directory));
      try {
        for (const form of forms) {
          await measureMultipartFiles(form, new AbortController().signal);
          let paused = false;
          form.on('data', (chunk) => {
            if (Buffer.isBuffer(chunk)) {
              form.pause();
              paused = true;
            }
          });
          form.resume();
          await vi.waitFor(() => expect(paused).toBe(true));
        }
        await vi.waitFor(() => {
          const release = reserveLocalReadSlot();
          try {
            reserveLocalReadSlot()();
          } finally {
            release();
          }
        });
      } finally {
        forms.forEach(releaseFormData);
      }
    });
  });

  it('rejects non-regular multipart inputs and closes earlier descriptors', async () => {
    await withFile(async (directory, file) => {
      const form = createFormData([{ name: 'upload', type: 'file', value: [file, directory] }], directory);
      const open = vi.spyOn(fs.promises, 'open');
      try {
        await expect(measureMultipartFiles(form, new AbortController().signal)).rejects.toThrow();
        const first = await open.mock.results[0].value;
        await vi.waitFor(() => expect(first.fd).toBe(-1));
      } finally {
        releaseFormData(form);
        open.mockRestore();
      }
    });
  });

  it.each(['multipart payload', ''])('sends the measured files even after atomic replacement (payload=%j)', async (payload) => {
    await withFile(async (directory, file) => {
      await writeFile(file, payload);
      const open = vi.spyOn(fs.promises, 'open');
      const form = createFormData([{ name: 'upload', type: 'file', value: [file, file, file] }], directory);
      try {
        const length = await measureMultipartFiles(form, new AbortController().signal);
        expect(open).toHaveBeenCalledTimes(3);
        await rename(file, join(directory, 'original.txt'));
        await writeFile(file, 'replacement');
        const chunks: Buffer[] = [];
        const complete = new Promise<void>((resolve, reject) => {
          form.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          form.once('end', resolve);
          form.once('error', reject);
        });
        form.resume();
        await complete;
        const body = Buffer.concat(chunks);
        expect(body.length).toBe(length);
        expect(body.toString()).not.toContain('replacement');
        const handles = await Promise.all(open.mock.results.map(({ value }) => value));
        expect(handles.every((handle) => handle.fd === -1)).toBe(true);
      } finally {
        releaseFormData(form);
        open.mockRestore();
      }
    });
  });

  it.each([3, 32, 33, 65])('uploads %i parts with measured Content-Length and bounded descriptors', async (count) => {
    await withFile(async (directory, file) => {
      const nativeOpen = fs.promises.open;
      const handlesSeen: Array<Awaited<ReturnType<typeof nativeOpen>>> = [];
      let peak = 0;
      const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await nativeOpen(...args);
        handlesSeen.push(handle);
        peak = Math.max(peak, handlesSeen.filter((file) => file.fd !== -1).length);

        return handle;
      });
      const chunks: Buffer[] = [];
      let declaredLength: string | undefined;
      const local = http.createServer((req, res) => {
        declaredLength = req.headers['content-length'];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => res.end('ok'));
      });
      const instance = createAxiosInstance({ proxyMode: 'off', timeout: 5000 });
      const form = createFormData([{ name: 'upload', type: 'file', value: Array(count).fill(file) }], directory);
      try {
        expect(open).not.toHaveBeenCalled();
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        const response = await instance.post('http://127.0.0.1:' + (local.address() as net.AddressInfo).port, form, { headers: form.getHeaders() });
        await readResponseBody(response.data, response.request);
        expect(open).toHaveBeenCalledTimes(count > 32 ? count * 2 : count);
        expect(peak).toBe(count > 32 ? 1 : count);
        expect(Buffer.concat(chunks).toString().match(/multipart payload/g)).toHaveLength(count);
        expect(declaredLength).toBe(String(Buffer.concat(chunks).length));
        const handles = await Promise.all(open.mock.results.map(({ value }) => value));
        expect(handles.every((handle) => handle.fd === -1)).toBe(true);
      } finally {
        instance.dispose();
        releaseFormData(form);
        open.mockRestore();
        local.closeAllConnections?.();
        if (local.listening) {
          await new Promise<void>((resolve) => local.close(() => resolve()));
        }
      }
    });
  });

  it.each([false, true])('shares capacity and queues streaming reopens (cancel=%s)', async (cancel) => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs.promises, 'open');
      const large = createFormData([{ name: 'upload', type: 'file', value: Array(64).fill(file) }], directory);
      const small = createFormData([{ name: 'upload', type: 'file', value: [file] }], directory);
      let releaseFirst: (() => void) | undefined;
      let releaseSecond: (() => void) | undefined;
      try {
        const length = await measureMultipartFiles(large, new AbortController().signal);
        const measuredHandles = await Promise.all(open.mock.results.map(({ value }) => value));
        expect(measuredHandles.every((handle) => handle.fd === -1)).toBe(true);
        await expect(measureMultipartFiles(small, new AbortController().signal)).resolves.toBeGreaterThan(0);
        releaseFirst = reserveLocalReadSlot();
        releaseSecond = reserveLocalReadSlot();
        const chunks: Buffer[] = [];
        const complete = new Promise<void>((resolve, reject) => {
          large.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          large.once('end', resolve);
          large.once('error', reject);
        });
        // Observe a rejection even if an assertion fails before the await.
        void complete.catch(() => undefined);
        large.resume();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(open).toHaveBeenCalledTimes(65);
        if (cancel) {
          await releaseFormData(large);
          releaseFirst();
          releaseSecond();
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(open).toHaveBeenCalledTimes(65);

          return;
        }
        releaseFirst();
        releaseSecond();
        await complete;
        expect(Buffer.concat(chunks).length).toBe(length);
        expect(open).toHaveBeenCalledTimes(129);
      } finally {
        releaseFirst?.();
        releaseSecond?.();
        await Promise.all([releaseFormData(large), releaseFormData(small)]);
        open.mockRestore();
      }
    });
  });

  it('reserves a streaming descriptor before sending a large form with a text prefix', async () => {
    await withFile(async (directory, file) => {
      const makeForm = (count: number) => createFormData([
        { name: 'prefix', type: 'text', value: 'start' },
        { name: 'files', type: 'file', value: Array(count).fill(file) }
      ], directory);
      const signal = new AbortController().signal;
      const large = makeForm(33);
      const first = makeForm(32);
      const second = makeForm(31);
      const excess = makeForm(1);
      const next = makeForm(1);
      try {
        const length = await measureMultipartFiles(large, signal);
        await measureMultipartFiles(first, signal);
        await measureMultipartFiles(second, signal);
        await expect(measureMultipartFiles(excess, signal)).rejects.toMatchObject({ code: 'EBUSY' });
        const chunks: Buffer[] = [];
        large.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        const complete = once(large, 'end');
        large.resume();
        await complete;
        expect(Buffer.concat(chunks).length).toBe(length);
        await expect(measureMultipartFiles(next, signal)).resolves.toBeGreaterThan(0);
      } finally {
        await Promise.all([large, first, second, excess, next].map(releaseFormData));
      }
    });
  });

  it.each(['replacement', 'resize'])('rejects a changed large-form file before streaming it (%s)', async (mode) => {
    await withFile(async (directory, file) => {
      const open = vi.spyOn(fs.promises, 'open');
      const form = createFormData([{ name: 'upload', type: 'file', value: Array(65).fill(file) }], directory);
      try {
        expect(await measureMultipartFiles(form, new AbortController().signal)).toBeGreaterThan(0);
        expect(open).toHaveBeenCalledTimes(65);
        const measuredHandles = await Promise.all(open.mock.results.map(({ value }) => value));
        expect(measuredHandles.every((handle) => handle.fd === -1)).toBe(true);
        if (mode === 'replacement') {
          await rename(file, join(directory, 'original.txt'));
          await writeFile(file, 'multipart payload');
        } else {
          await writeFile(file, 'changed size');
        }
        const complete = new Promise<void>((resolve, reject) => {
          form.once('end', resolve);
          form.once('error', reject);
        });
        const failure = expect(complete).rejects.toThrow('Multipart file changed after measurement');
        form.resume();
        await failure;
      } finally {
        await releaseFormData(form);
        open.mockRestore();
      }
    });
  });

  it('waits for all retained multipart descriptors before replaying an early 307', async () => {
    await withFile(async (directory, file) => {
      await writeFile(file, Buffer.alloc(16 * 1024 * 1024, 97));
      const small = join(directory, 'small.txt');
      await writeFile(small, 'small');
      let firstRequest: http.IncomingMessage | undefined;
      let received = 0;
      const local = http.createServer((req, res) => {
        if (req.url === '/start') {
          firstRequest = req;
          req.once('data', () => {
            req.pause();
            res.writeHead(307, { Location: '/next', 'Content-Length': 0 });
            res.end();
          });
        } else {
          req.on('data', (chunk) => { received += chunk.length; });
          req.on('end', () => res.end('ok'));
        }
      });
      const open = vi.spyOn(fs.promises, 'open');
      const fields = [{ name: 'upload', type: 'file', value: [file, ...Array(31).fill(small)] }];
      const form = createFormData(fields, directory);
      const instance = createAxiosInstance({ proxyMode: 'off', collectionPath: directory, timeout: 10000 });
      try {
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        const response = await instance.request({
          url: 'http://127.0.0.1:' + (local.address() as { port: number }).port + '/start',
          method: 'post', data: form, headers: form.getHeaders(), _originalMultipartData: fields, collectionPath: directory
        } as InternalAxiosRequestConfig);
        expect((await readResponseBody(response.data, response.request)).toString()).toBe('ok');
        expect(received).toBeGreaterThan(16 * 1024 * 1024);
        expect(open).toHaveBeenCalledTimes(64);
      } finally {
        instance.dispose();
        await releaseFormData(form);
        open.mockRestore();
        firstRequest?.destroy();
        local.closeAllConnections?.();
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    });
  }, 20000);

  it.each([false, true])('releases original and recreated parts after a 307 redirect (fails=%s)', async (fails) => {
    await withFile(async (directory, file) => {
      const bodies: string[] = [];
      const contentTypes: string[] = [];
      const local = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          bodies.push(Buffer.concat(chunks).toString());
          contentTypes.push(req.headers['content-type'] || '');
          if (req.url === '/start') {
            res.writeHead(307, { Location: '/next', 'Content-Length': 0 });
          }
          res.end(req.url === '/start' ? undefined : 'ok');
        });
      });
      const open = vi.spyOn(fs.promises, 'open');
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
        for (const [index, body] of bodies.entries()) {
          expect(body).toContain('multipart payload');
          const boundary = /boundary=([^;]+)/.exec(contentTypes[index])?.[1];
          expect(boundary).toBeTruthy();
          expect(body).toContain('--' + boundary + '\r\n');
          expect(body).toContain('--' + boundary + '--');
        }
        expect(open).toHaveBeenCalledTimes(fails ? 1 : 2);
        instance.dispose();
        const handles = await Promise.all(open.mock.results.map(({ value }) => value));
        await vi.waitFor(() => expect(handles.every((handle) => handle.fd === -1)).toBe(true));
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
