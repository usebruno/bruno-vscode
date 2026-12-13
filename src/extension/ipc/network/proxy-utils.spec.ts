import { workspace } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { SocksProxyAgent } from 'socks-proxy-agent';
import type { HttpProxyAgent } from 'http-proxy-agent';
import { createRequestAgent, resolveProxyRoute } from './proxy-utils';
import { Readable } from 'stream';
import axios, { AxiosError } from 'axios';
import http from 'http';
import net from 'net';
import tls from 'tls';
import type { HttpsProxyAgent } from 'https-proxy-agent';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { SocksClient } from 'socks';
import { createRequestDeadline, pendingProxyConnections } from './request-lifecycle';
import type { Worker, WorkerOptions } from 'worker_threads';
import { confirmSystemProxyReplacement, discoverSystemProxy } from './system-proxy-discovery';

vi.mock('./system-proxy-discovery', () => ({
  discoverSystemProxy: vi.fn(async () => ({ no_proxy: 'printer' })),
  confirmSystemProxyReplacement: vi.fn(async () => null)
}));

// Observe real worker startup and exit, without adding test hooks to production.
const workers = vi.hoisted(() => [] as Array<{ worker: Worker; url: string; online: boolean; exited: boolean }>);
// Block the sibling before PAC evaluation, not just before result delivery.
const evaluationGate = vi.hoisted(() => ({ url: '', buffer: undefined as SharedArrayBuffer | undefined }));
const terminationGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, started: false }));
const startupFailure = vi.hoisted(() => ({ code: '' }));
const beforeTerminationGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, started: false }));
const boundedAssertion = async (assertion: PromiseLike<unknown>, message = 'Cancellation did not settle before termination gate release'): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([assertion, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 1000);
    })]);
  } finally {
    clearTimeout(timer);
  }
};
vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  class ObservedWorker extends actual.Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      if (startupFailure.code) {
        throw Object.assign(new Error('Worker startup failed'), { code: startupFailure.code });
      }
      const url = String(options?.workerData?.requestUrl);
      const gate = url === evaluationGate.url ? evaluationGate.buffer : undefined;
      const wasmFailure = url === 'http://wasm-failure.test/';
      const dnsFailure = /^http:\/\/pac-dns-(ENOMEM|EAI_MEMORY|EAI_AGAIN|ENOTFOUND)\.test\/$/i.exec(url)?.[1]?.toUpperCase();
      const interfaceResult = /^http:\/\/pac-interface-(EMFILE|ENOBUFS|wrapped-EMFILE|wrapped-ENOBUFS|success)\.test\/$/i.exec(url)?.[1]?.toUpperCase();
      const prelude = gate ? 'Atomics.wait(new Int32Array(workerData.gate), 0, 0);' : wasmFailure ? [
        'const fs = require("node:fs");',
        'const read = fs.readFileSync;',
        'fs.readFileSync = (file, ...args) => {',
        '  if (String(file).endsWith(".wasm")) {',
        '    throw Object.assign(new Error("Too many open files"), { code: "EMFILE" });',
        '  }',
        '  return read(file, ...args);',
        '};'
      ].join('\n') : dnsFailure ? [
        'const dns = require("node:dns");',
        'dns.lookup = (...args) => { const callback = args.at(-1); process.nextTick(() => callback(Object.assign(new Error("mock DNS failure"), { code: ' + JSON.stringify(dnsFailure) + ' }))); };'
      ].join('\n') : interfaceResult ? [
        'const os = require("node:os");',
        interfaceResult === 'SUCCESS'
          ? 'os.networkInterfaces = () => ({ test: [{ family: "IPv4", internal: false, address: "192.0.2.123" }] });'
          : 'os.networkInterfaces = () => { throw Object.assign(new Error("mock interface failure"), ' +
            JSON.stringify(interfaceResult.startsWith('WRAPPED-')
              ? { code: 'ERR_SYSTEM_ERROR', info: { code: interfaceResult.slice('WRAPPED-'.length) } }
              : { code: interfaceResult }) + '); };'
      ].join('\n') : '';
      super(prelude ? 'const { workerData } = require("worker_threads");' + prelude + 'require(workerData.filename);' : filename,
        prelude ? { ...options, eval: true, workerData: { ...options?.workerData, gate, filename: String(filename) } } : options);
      const record = { worker: this, url, online: false, exited: false };
      workers.push(record);
      this.once('online', () => {
        record.online = true;
      });
      this.once('exit', () => {
        record.exited = true;
      });
    }

    override async terminate(): Promise<number> {
      const before = beforeTerminationGate.wait;
      if (before) {
        beforeTerminationGate.started = true;
        await before;
      }
      const gate = terminationGate.wait;
      const termination = super.terminate();
      if (gate) {
        terminationGate.started = true;
        await gate;
      }

      return termination;
    }
  }

  return { ...actual, Worker: ObservedWorker };
});

// Existing URL assertions exercise endpoint parsing and bypass behavior. Route
// policy assertions below also distinguish an explicit DIRECT from delegation.
const resolveProxyUrl = async (...args: Parameters<typeof resolveProxyRoute>): Promise<URL | undefined> => {
  const route = await resolveProxyRoute(...args);

  return route.kind === 'proxy' ? route.url : undefined;
};

describe('system proxy discovery', () => {
  type ProxyUtils = typeof import('./proxy-utils');
  let getSystemProxyConfig: ProxyUtils['getSystemProxyConfig'];
  let refreshSystemProxySnapshot: ProxyUtils['refreshSystemProxySnapshot'];
  let setSystemProxySnapshotListener: ProxyUtils['setSystemProxySnapshotListener'];

  beforeEach(async () => {
    vi.resetModules();
    vi.mocked(discoverSystemProxy).mockReset();
    vi.mocked(confirmSystemProxyReplacement).mockReset();
    ({ getSystemProxyConfig, refreshSystemProxySnapshot, setSystemProxySnapshotListener } = await import('./proxy-utils'));
  });

  it('applies environment bypass syntax even when replacing a reversed KDE list', async () => {
    vi.stubEnv('no_proxy', 'internal.test');
    try {
      vi.mocked(discoverSystemProxy).mockResolvedValue({ source: 'linux-system', no_proxy: 'old.test', kdeBypass: 'only' });
      const current = await getSystemProxyConfig();
      expect(current.kdeBypass).toBeUndefined();
      expect(current.no_proxy).toBe('internal.test');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves scheme-less environment routing without rewriting explicit schemes', async () => {
    const names = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
    const clearNames = process.platform === 'win32' ? names : [...names, ...names.map((name) => name.toUpperCase())];
    for (const name of clearNames) {
      vi.stubEnv(name, '');
    }
    try {
      const httpsKey = process.platform === 'win32' ? 'https_proxy' : 'HTTPS_PROXY';
      const allKey = process.platform === 'win32' ? 'all_proxy' : 'ALL_PROXY';
      vi.stubEnv('http_proxy', 'plain.example:8080');
      vi.stubEnv(httpsKey, 'secure.example:8443');
      vi.stubEnv(allKey, 'fallback.example:8888');
      let finishDiscovery!: (snapshot: { no_proxy: string }) => void;
      vi.mocked(discoverSystemProxy).mockImplementationOnce(() => new Promise((resolve) => { finishDiscovery = resolve; }));
      const first = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('https://example.test'))).toBe(first);
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(first);
      expect(getSystemProxyConfig()).toBe(first);
      finishDiscovery({ no_proxy: 'printer' });
      let system = await first;
      expect(getSystemProxyConfig()).toBe(first);
      expect(system.http_proxy).toBe('http://plain.example:8080');
      expect(system.https_proxy).toBe('https://secure.example:8443');
      expect(system.no_proxy).toBe('printer');

      vi.stubEnv('no_proxy', ' , ;  ');
      const refreshed = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(refreshed);
      expect((await refreshed).no_proxy).toBe('printer');
      vi.stubEnv('no_proxy', 'current.test');
      expect((await getSystemProxyConfig()).no_proxy).toBe('current.test');
      vi.stubEnv('no_proxy', '');
      const restored = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(restored);
      expect((await restored).no_proxy).toBe('printer');

      // Removing a bypass while its masked discovery is still pending must
      // also wait for the new OS snapshot, rather than selecting a proxy.
      let finishMasked!: (snapshot: { no_proxy: string }) => void;
      vi.mocked(discoverSystemProxy).mockImplementationOnce(() => new Promise((resolve) => { finishMasked = resolve; }));
      vi.stubEnv('no_proxy', 'pending.test');
      const masked = getSystemProxyConfig();
      vi.stubEnv('no_proxy', '');
      const unmasked = getSystemProxyConfig();
      try {
        expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(unmasked);
        expect((await unmasked).no_proxy).toBe('printer');
      } finally {
        finishMasked({ no_proxy: 'pending.test' });
        await masked;
      }

      vi.stubEnv(httpsKey, 'http://proxy.example:8080/path');
      const invalid = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('https://example.test'))).toBe(invalid);
      await invalid;

      vi.stubEnv(httpsKey, ' http://secure.example:8443 ');
      system = await getSystemProxyConfig();
      expect(system.https_proxy).toBe('http://secure.example:8443');

      vi.stubEnv('http_proxy', '   ');
      vi.stubEnv(httpsKey, '   ');
      system = await getSystemProxyConfig();
      expect(system.http_proxy).toBe('http://fallback.example:8888');
      expect(system.https_proxy).toBe('http://fallback.example:8888');

      vi.stubEnv(allKey, 'https://fallback.example:8443');
      system = await getSystemProxyConfig();
      expect(system.http_proxy).toBe('https://fallback.example:8443');
      expect(system.https_proxy).toBe('https://fallback.example:8443');

      vi.stubEnv(allKey, 'socks5h://fallback.example:1080');
      system = await getSystemProxyConfig();
      expect(system.http_proxy).toBe('socks5h://fallback.example:1080');
      expect(system.https_proxy).toBe('socks5h://fallback.example:1080');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('does not discard a known PAC on an environment-only discovery failure', async () => {
    const discover = vi.mocked(discoverSystemProxy);
    try {
      vi.stubEnv('http_proxy', 'http://first.test:8080');
      discover.mockResolvedValueOnce({ pac_url: 'https://pac.test/proxy.pac', source: 'system', pacProvider: 'wininet' });
      expect((await getSystemProxyConfig()).pac_url).toBe('https://pac.test/proxy.pac');
      vi.stubEnv('http_proxy', 'http://next.test:8080');
      discover.mockResolvedValueOnce({ source: 'environment' });
      await expect(getSystemProxyConfig(new URL('http://example.test'))).rejects.toThrow('discovery failed');
      discover.mockResolvedValueOnce({ source: 'system', pac_url: null });
      vi.mocked(confirmSystemProxyReplacement).mockResolvedValueOnce({ source: 'system', pac_url: null });
      expect((await getSystemProxyConfig()).pac_url).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps tracking the Linux provider after an explicit PAC switches to automatic discovery', async () => {
    const discover = vi.mocked(discoverSystemProxy);
    const confirm = vi.mocked(confirmSystemProxyReplacement);
    try {
      vi.stubEnv('http_proxy', 'http://first.test:8080');
      discover.mockResolvedValueOnce({ source: 'linux-system', pac_url: 'https://proxy.test/script', pacProvider: 'linux' });
      await getSystemProxyConfig();
      vi.stubEnv('http_proxy', 'http://second.test:8080');
      discover.mockResolvedValueOnce({ source: 'linux-system', autoDetect: true, pacProvider: 'linux' });
      await expect(getSystemProxyConfig()).resolves.toMatchObject({ autoDetect: true });
      expect(confirm).not.toHaveBeenCalled();
      vi.stubEnv('http_proxy', 'http://third.test:8080');
      discover.mockResolvedValueOnce({ source: 'environment' });
      confirm.mockResolvedValueOnce(null);
      await expect(getSystemProxyConfig()).rejects.toThrow('discovery failed');
      expect(confirm).toHaveBeenCalledWith('linux', { source: 'environment' }, discoverSystemProxy);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('publishes discovery failure and recovery without exposing a stale error', async () => {
    const listener = vi.fn();
    const discover = vi.mocked(discoverSystemProxy);
    setSystemProxySnapshotListener(listener);
    try {
      vi.stubEnv('http_proxy', 'http://display-recovery.test:8080');
      discover.mockRejectedValueOnce(new Error('discovery failed'));
      await expect(getSystemProxyConfig()).rejects.toThrow('discovery failed');
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ discoveryError: true }));
      discover.mockResolvedValueOnce({ source: 'system', no_proxy: 'printer' });
      await expect(getSystemProxyConfig()).resolves.toMatchObject({ source: 'system' });
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener.mock.calls[1][0].discoveryError).toBeUndefined();
    } finally {
      setSystemProxySnapshotListener(undefined);
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])('does not publish superseded renderer discovery (failure=%s)', async (fails) => {
    const listener = vi.fn();
    const discover = vi.mocked(discoverSystemProxy);
    let complete!: (snapshot: { source: string; no_proxy: string }) => void;
    let reject!: (error: Error) => void;
    setSystemProxySnapshotListener(listener);
    try {
      vi.stubEnv('http_proxy', 'http://old-renderer.test:8080');
      discover.mockImplementationOnce(() => new Promise((resolve, fail) => {
        complete = resolve;
        reject = fail;
      }));
      expect(refreshSystemProxySnapshot()).toMatchObject({ http_proxy: 'http://old-renderer.test:8080' });
      expect(listener).not.toHaveBeenCalled();
      const old = getSystemProxyConfig();
      vi.stubEnv('http_proxy', 'http://new-renderer.test:8080');
      discover.mockResolvedValueOnce({ source: 'system', no_proxy: 'current.test' });
      refreshSystemProxySnapshot();
      const current = await getSystemProxyConfig();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith(current);

      if (fails) {
        reject(new Error('superseded discovery failed'));
        await expect(old).resolves.toBe(current);
      } else {
        complete({ source: 'system', no_proxy: 'old.test' });
        await old;
      }
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith(current);

      // A later renderer still receives the current cached snapshot without
      // starting discovery again.
      const calls = discover.mock.calls.length;
      expect(refreshSystemProxySnapshot()).toBeUndefined();
      expect(discover).toHaveBeenCalledTimes(calls);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith(current);
    } finally {
      complete?.({ source: 'system', no_proxy: 'old.test' });
      setSystemProxySnapshotListener(undefined);
      vi.unstubAllEnvs();
    }
  });

  it('clears a known PAC only after explicit native removal is confirmed', async () => {
    const discover = vi.mocked(discoverSystemProxy);
    const confirm = vi.mocked(confirmSystemProxyReplacement);
    try {
      vi.stubEnv('http_proxy', 'http://pac-before.test:8080');
      discover.mockResolvedValueOnce({ pac_url: 'https://pac.test/proxy.pac', source: 'system', pacProvider: 'wininet' });
      expect((await getSystemProxyConfig()).pac_url).toBe('https://pac.test/proxy.pac');
      vi.stubEnv('http_proxy', 'http://pac-after.test:8080');
      discover.mockResolvedValueOnce({ source: 'windows-system', pac_url: null });
      await expect(getSystemProxyConfig()).rejects.toThrow('discovery failed');
      discover.mockResolvedValueOnce({ source: 'environment' });
      confirm.mockResolvedValueOnce({ source: 'environment' });
      expect((await getSystemProxyConfig()).http_proxy).toBe('http://pac-after.test:8080');
      expect(confirm).toHaveBeenLastCalledWith('wininet', { source: 'environment' }, discoverSystemProxy);
      discover.mockResolvedValueOnce({ source: 'environment' });
      await expect(getSystemProxyConfig()).resolves.toMatchObject({ source: 'environment' });
    } finally {
      vi.unstubAllEnvs();
    }
  });


  it('does not apply native <local> to an environment override', async () => {
    try {
      vi.stubEnv('http_proxy', 'http://proxy.test:8080');
      vi.stubEnv('no_proxy', '<LOCAL>,allowed.test');
      const snapshot = await getSystemProxyConfig();
      expect((await resolveProxyRoute(new URL('http://printer'), 'system', undefined, snapshot)).kind).toBe('proxy');
      expect((await resolveProxyRoute(new URL('http://allowed.test'), 'system', undefined, snapshot)).kind).toBe('direct');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the current discovery when a superseded lookup finds a PAC', async () => {
    const discover = vi.mocked(discoverSystemProxy);
    try {
      vi.stubEnv('http_proxy', 'http://first.test:8080');
      discover.mockResolvedValueOnce({ pac_url: 'https://old.test/pac', pacProvider: 'linux' });
      const first = getSystemProxyConfig();
      vi.stubEnv('http_proxy', 'http://next.test:8080');
      discover.mockResolvedValueOnce({ source: 'linux-system', pac_url: 'https://new.test/pac', pacProvider: 'linux' });
      const current = getSystemProxyConfig();
      expect(await first).toBe(await current);
      expect((await current).pac_url).toBe('https://new.test/pac');
      vi.stubEnv('http_proxy', '');
      discover.mockResolvedValueOnce({ source: 'environment' });
      await expect(getSystemProxyConfig()).rejects.toThrow('discovery failed');
      expect(confirmSystemProxyReplacement).toHaveBeenCalledWith('linux', { source: 'environment' }, discover);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('proxy routing using the shared requests package', () => {
  it.each(['printer', '[2001:db8::1]'])('distinguishes omitted and explicit bypass ports for %s', async (host) => {
    const route = (port: number, rule: string) => resolveProxyRoute(new URL('http://' + host + ':' + port), 'system',
      undefined, { http_proxy: 'http://proxy.test:8080', no_proxy: host + rule });
    expect((await route(8080, ':0')).kind).toBe('proxy');
    expect((await route(0, ':80')).kind).toBe('proxy');
    expect((await route(8080, ':8080')).kind).toBe('direct');
    expect((await route(8000, ':8080')).kind).toBe('proxy');
    expect((await route(8000, '')).kind).toBe('direct');
  });

  it.each([undefined, 'https://pac.test/proxy.pac'])('delegates WPAD to the host before static bypass or explicit PAC (%s)', async (pac_url) => {
    const automatic = { autoDetect: true, winInetVerified: false, no_proxy: '*', pac_url };
    await expect(resolveProxyRoute(new URL('http://internal.test'), 'system', undefined, automatic))
      .resolves.toEqual({ kind: 'vscode-managed' });
  });

  it('delegates WPAD when VS Code explicitly overrides the agent', async () => {
    const support = vi.spyOn(workspace.getConfiguration('http'), 'get').mockReturnValue('override');
    try {
      await expect(resolveProxyRoute(new URL('https://internal.test'), 'system', undefined, { autoDetect: true }))
        .resolves.toEqual({ kind: 'vscode-managed' });
    } finally {
      support.mockRestore();
    }
  });

  it.each(['off', 'on', 'fallback'])('rejects WPAD when VS Code cannot override the TLS agent (%s)', async (mode) => {
    const pac_url = 'https://pac.test/proxy.pac';
    const configuration = workspace.getConfiguration('http');
    const support = vi.spyOn(configuration, 'get').mockReturnValue(mode);
    try {
      await expect(resolveProxyRoute(new URL('http://internal.test'), 'system', undefined, { autoDetect: true, pac_url }))
        .rejects.toThrow('requires VS Code HTTP proxy support');
    } finally {
      support.mockRestore();
    }
  });

  it('rejects an unverified WinHTTP discovery before considering bypass or host fallback', async () => {
    await expect(resolveProxyRoute(new URL('http://internal.test'), 'system', undefined, {
      winInetVerified: true, winHttpVerified: false, discoveryError: true, no_proxy: '*'
    })).rejects.toMatchObject({ code: 'EAGAIN' });
  });

  it('rejects an unverified WinINet discovery before considering bypass or the host fallback', async () => {
    const target = new URL('http://internal.test');
    for (const no_proxy of [null, '*']) {
      await expect(resolveProxyRoute(target, 'system', undefined, { winInetVerified: false, discoveryError: true, no_proxy }))
        .rejects.toMatchObject({ code: 'EAGAIN' });
    }
    await expect(resolveProxyRoute(target, 'system', undefined, { winInetVerified: true })).resolves.toEqual({ kind: 'vscode-managed' });
  });

  it.each([
    ['localhost;<-loopback>', 'proxy'],
    ['<-loopback>;localhost', 'direct'],
    ['*;<-loopback>', 'proxy'],
    ['<-loopback>;*', 'direct']
  ])('honors the last WinINet rule for loopback (%s)', async (no_proxy, expected) => {
    const system = { http_proxy: 'http://proxy.test:8080', windowsBypass: 'wininet' as const, no_proxy };
    expect((await resolveProxyRoute(new URL('http://localhost'), 'system', undefined, system)).kind).toBe(expected);
  });

  it('keeps literal WinINet exclusions exact after implicit loopback bypass is disabled', async () => {
    const system = { http_proxy: 'http://proxy.test:8080', windowsBypass: 'wininet' as const, no_proxy: '<-loopback>;127.0.0.2' };
    const route = (host: string) => resolveProxyRoute(new URL('http://' + host), 'system', undefined, system);
    expect((await route('localhost')).kind).toBe('proxy');
    expect((await route('127.0.0.1')).kind).toBe('proxy');
    expect((await route('127.0.0.2')).kind).toBe('direct');
  });

  it.each(['localhost', 'loopback', '127.0.0.1', '[::1]'])('honors WinINet implicit bypass and its override for %s', async (host) => {
    const target = new URL('http://' + host);
    const system = { http_proxy: 'http://proxy.test:8080', windowsBypass: 'wininet' as const };
    expect((await resolveProxyRoute(target, 'system', undefined, system)).kind).toBe('direct');
    expect((await resolveProxyRoute(target, 'system', undefined, { ...system, no_proxy: '<-LOOPBACK>' })).kind).toBe('proxy');
    expect((await resolveProxyRoute(target, 'system', undefined, { ...system, windowsBypass: undefined })).kind).toBe('proxy');
  });

  it('applies Windows wildcard bypass only to OS-provided patterns', async () => {
    const system = { http_proxy: 'http://proxy.test:8080', no_proxy: 'printer*', windowsBypass: 'winhttp' as const };
    const printer = new URL('http://printer1/');
    expect(await resolveProxyRoute(printer, 'system', undefined, system)).toEqual({ kind: 'direct' });
    expect((await resolveProxyRoute(new URL('http://unrelated.test/'), 'system', undefined, system)).kind).toBe('proxy');
    expect((await resolveProxyRoute(printer, 'system', undefined, { ...system, windowsBypass: undefined })).kind).toBe('proxy');
    const ipSystem = { ...system, no_proxy: '192.168.*' };
    expect(await resolveProxyRoute(new URL('http://192.168.1.10/'), 'system', undefined, ipSystem)).toEqual({ kind: 'direct' });
    expect((await resolveProxyRoute(new URL('http://192.169.1.10/'), 'system', undefined, ipSystem)).kind).toBe('proxy');
    expect((await resolveProxyRoute(new URL('http://192.168.1.10/'), 'system', undefined, { ...ipSystem, windowsBypass: undefined })).kind).toBe('proxy');
  });

  it.each([
    ['https://printer1/', 'https://printer*', true],
    ['http://printer1/', 'https://printer*', false],
    ['https://192.168.1.10/', 'https://192.168.0.0/16', true],
    ['http://192.168.1.10/', 'https://192.168.0.0/16', false],
    ['https://printer1:8443/', 'https://printer*:8443', true],
    ['https://printer1/', 'https://printer*:8443', false]
  ])('honors native Windows bypass scheme and port: %s / %s', async (target, bypass, direct) => {
    const system = { http_proxy: 'http://proxy.test:8080', https_proxy: 'http://proxy.test:8080', no_proxy: String(bypass) };
    expect((await resolveProxyRoute(new URL(String(target)), 'system', undefined, { ...system, windowsBypass: 'winhttp' as const })).kind).toBe(direct ? 'direct' : 'proxy');
    expect((await resolveProxyRoute(new URL(String(target)), 'system', undefined, { ...system, windowsBypass: undefined })).kind).toBe('proxy');
  });

  it('distinguishes no system route from explicit direct routing', async () => {
    const target = new URL('https://example.test');
    expect(await resolveProxyRoute(target, 'system', undefined, {})).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'system', undefined, { http_proxy: 'http://proxy.test' })).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'system', undefined, { https_proxy: ' ' })).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'off')).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'system', undefined, { no_proxy: 'example.test' })).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'on', { hostname: 'proxy.test', bypassProxy: 'example.test' })).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'system', undefined, { https_proxy: 'http://proxy.test' }))
      .toEqual({ kind: 'proxy', url: new URL('http://proxy.test') });
  });
  it('preserves localhost for a legacy blank host with an explicit port', async () => {
    await expect(resolveProxyUrl(new URL('https://example.test'), 'on', { hostname: '', port: 3128 })).resolves.toEqual(new URL('http://localhost:3128/'));
  });

  it('preserves the existing manual localhost:8080 fallback and rejects missing configurations', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {})).resolves.toEqual(new URL('http://localhost:8080/'));
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: '', port: '' })).resolves.toEqual(new URL('http://localhost:8080/'));
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: '', port: 0 })).rejects.toThrow('Invalid proxy configuration');
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on')).rejects.toThrow('Invalid proxy configuration');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com' }))?.href)
      .toBe('http://proxy.example.com:8080/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '' }))?.href)
      .toBe('http://proxy.example.com:8080/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '8080' }))?.href)
      .toBe('http://proxy.example.com:8080/');
  });

  it.each([
    ['http', 8080],
    ['https', 8080],
    ['socks4', 8080],
    ['socks5', 8080]
  ] as const)('uses the existing %s manual port %d for a blank port and preserves explicit ports', async (protocol, expectedPort) => {
    const target = new URL('https://example.test');
    for (const port of [undefined, null, '', 8080, '8443']) {
      const proxy = await resolveProxyUrl(target, 'on', { protocol, hostname: 'proxy.example.com', port });
      expect(proxy?.hostname).toBe('proxy.example.com');
      const agent = createRequestAgent(target, proxy, {});
      try {
        const connectionPort = agent instanceof SocksProxyAgent
          ? agent.proxy.port
          : (agent as unknown as { connectOpts: { port: number } }).connectOpts.port;
        expect(connectionPort).toBe(port == null || port === '' ? expectedPort : Number(port));
      } finally {
        agent.destroy();
      }
    }
  });

  it('encodes credentials and respects disabled auth', async () => {
    const target = new URL('https://example.com');
    const proxy = await resolveProxyUrl(target, 'on', {
      hostname: 'proxy.example.com', port: 8080, auth: { username: 'a@b', password: 'x:y' }
    });
    expect(proxy?.href).toBe('http://a%40b:x%3Ay@proxy.example.com:8080/');
    expect((await resolveProxyUrl(target, 'on', {
      hostname: '::1', auth: { disabled: true, username: 'user', password: 'secret' }
    }))?.href).toBe('http://[::1]:8080/');
  });

  it('uses the matching system protocol and honours bypass rules', async () => {
    const system = { http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8081', no_proxy: 'localhost,.internal.example.com' };
    expect((await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, system))?.hostname).toBe('plain');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, system))?.hostname).toBe('secure');
    expect(await resolveProxyUrl(new URL('https://api.internal.example.com'), 'system', undefined, system)).toBeUndefined();
    expect(await resolveProxyUrl(new URL('https://example.com'), 'off', undefined, system)).toBeUndefined();
    expect(await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, { http_proxy: system.http_proxy })).toBeUndefined();
    expect(await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, { https_proxy: system.https_proxy })).toBeUndefined();
  });

  it('preserves system fully qualified hostnames, IDNs, wildcards and ports without changing the requested URL', async () => {
    const cases: Array<[string, string, boolean]> = [
      ['http://printer/', '<local>', false],
      ['https://PRINTER:8443/', 'other.example;<LOCAL>', false],
      ['http://printer.example/', '<local>', false],
      ['http://printer./', '<local>', false],
      ['http://192.0.2.1/', '<local>', false],
      ['http://[2001:db8::1]/', '<local>', false],
      ['http://internal.example/', 'internal.example', true],
      ['http://internal.example./', 'internal.example', true],
      ['http://internal.example/', 'internal.example.', true],
      ['http://internal.example./', 'INTERNAL.EXAMPLE.', true],
      ['http://unrelated.example./', 'internal.example', false],
      ['http://notinternal.example./', '.internal.example.', false],
      ['http://child.internal.example./', '.internal.example.', true],
      ['http://child.internal.example./', '*.internal.example.', true],
      ['http://internal.example./', '*.internal.example.', false],
      ['http://myinternal.example./', '*internal.example.', true],
      ['https://internal.example./', 'internal.example.:443', true],
      ['http://internal.example./', 'internal.example.:443', false],
      ['http://child.internal.example.:8080/', '*.internal.example.:8080', true],
      ['http://child.internal.example.:8081/', '*.internal.example.:8080', false],
      ['https://bücher.example./', 'bücher.example.', true],
       ['http://127.0.0.1/', '*.０．０．１', true],
      ['https://xn--bcher-kva.example/', 'bücher.example', true],
      ['https://bücher.example./', 'xn--bcher-kva.example.', true],
      ['https://child.bücher.example./', '*.bücher.example.', true],
      ['http://unrelated.example/', 'internal.example,*', true],
      ['http://unrelated.example:8080/', '*:443', false],
      ['http://[2001:db8::1]/', '2001:0db8:0:0:0:0:0:1', true],
      ['https://[2001:db8::1]/', '[2001:0db8::1]:443', true],
      ['http://[2001:db8::1]/', '[2001:db8::1]:443', false],
      ['http://[2001:db8::2]/', '2001:db8::1', false],
      ['http://0.0.0.127/', '127', false],
      ['http://127.0.0.1/', '0x7f000001', false],
      ['http://10.20.1.2/', '10.20.1.2/32', true],
      ['http://10.20.1.3/', '10.20.1.2/32', false],
      ['http://10.20.1.2/', '0.0.0.0/0', true],
      ['http://example.test/', '0.0.0.0/0', false],
      ['http://[2001:db8::1]/', '2001:db8::1/128', true],
      ['http://[2001:db8::2]/', '2001:db8::1/128', false],
      ['http://[2001:db8::1]/', '::/0', true],
      ['http://10.20.1.2/', '::/0', false],
      ['http://[::ffff:10.20.1.2]/', '10.20.0.0/16', true],
      ['http://10.20.1.2/', '[::ffff:10.20.0.0]/95', false],
      ['http://10.20.1.2/', '10.20.0.0./16', false],
      ['http://10.20.1.2/', '10.20.0.0/016', false],
      ['http://[::1]/', '[::1]:bad', false],
      ['http://127.0.0.2/', '*127.1', false],
      ['http://127.0.0.2/', '127.1', true],
      ['http://127.0.0.2/', '*0177.0.0.1', false],
      ['http://127.0.0.2:8080/', '*localhost:8080', true],
      ['http://127.0.0.2:8081/', '*localhost:8080', false],
      ['http://[::1]/', '*127.0.0.1', true],
      ['http://127.0.0.2/', '*.localhost', false],
      ['http://127.0.0.1/', '*.0.0.1', true],
      ['http://127.0.0.2/', '*.0.0.1', false],
      ['http://[::1]/', '*[::1]', true],
      ['http://[2001:db8::1]/', '*::1', false]
    ];
    for (const [url, no_proxy, expected] of cases) {
      const target = new URL(url);
      const before = target.href;
      const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080', no_proxy };
      const route = await resolveProxyRoute(target, 'system', undefined, system);
      expect(route.kind, url + ' / ' + no_proxy).toBe(expected ? 'direct' : 'proxy');
      if (route.kind === 'proxy') {
        expect(route.url.hostname).toBe('proxy.example.com');
      }
      expect(target.href).toBe(before);
    }
  });

  it.each(['wininet', 'winhttp'] as const)('honors native %s simple-host exclusions', async (windowsBypass) => {
    const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080',
      no_proxy: 'other.example;<LOCAL>', windowsBypass };
    for (const target of ['http://printer/', 'https://PRINTER:8443/']) {
      expect((await resolveProxyRoute(new URL(target), 'system', undefined, system)).kind).toBe('direct');
    }
    for (const target of ['http://printer.example/', 'http://printer./', 'http://192.0.2.1/', 'http://[2001:db8::1]/']) {
      expect((await resolveProxyRoute(new URL(target), 'system', undefined, system)).kind).toBe('proxy');
    }
  });

  it('preserves system IPv4 and IPv6 CIDR exclusions without bypassing outside addresses', async () => {
    const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080',
      no_proxy: '10.20.0.0/16,2001:db8:abcd::/48,[::ffff:192.0.2.0]/120' };
    for (const target of ['http://10.20.1.2/', 'https://10.20.255.255/', 'http://[::ffff:10.20.1.2]/',
      'https://[2001:db8:abcd::1]/', 'http://192.0.2.5/']) {
      expect(await resolveProxyUrl(new URL(target), 'system', undefined, system)).toBeUndefined();
    }
    for (const target of ['http://10.21.1.2/', 'https://[2001:db8:abce::1]/', 'http://192.0.3.5/', 'http://example.test/']) {
      expect((await resolveProxyUrl(new URL(target), 'system', undefined, system))?.hostname).toBe('proxy.example.com');
    }
    for (const no_proxy of ['10.20.0.0/33', '10.20.0.0/-1', '10.20.0.0/16:80', '[10.20.0.0]/16', 'example.test/0', '[' + ':'.repeat(16_384) + '/64']) {
      expect((await resolveProxyUrl(new URL('http://10.20.1.2'), 'system', undefined, { ...system, no_proxy }))?.hostname)
        .toBe('proxy.example.com');
    }
  });

  it('matches mapped destinations against IPv6 ranges without matching native IPv4', async () => {
    const proxy = 'http://proxy.example.com:8080';
    for (const [target, bypass, direct] of [
      ['http://[::ffff:192.0.2.1]/', '::/0', true],
      ['http://192.0.2.1/', '::/0', false],
      ['http://[::ffff:192.0.2.1]/', '192.0.2.0/24', true],
      ['http://[::ffff:192.0.3.1]/', '192.0.2.0/24', false],
      ['http://[::ffff:192.0.2.1]/', '::ffff:192.0.0.0/80', true]
    ] as const) {
      const route = await resolveProxyRoute(new URL(target), 'system', undefined, { http_proxy: proxy, no_proxy: bypass });
      expect(route.kind).toBe(direct ? 'direct' : 'proxy');
    }
  });

  it('preserves system loopback and mapped-IP aliases and their port restrictions', async () => {
    const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080', no_proxy: 'localhost:8080,192.0.2.1' };
    for (const target of ['http://127.0.0.2:8080/', 'http://[::1]:8080/', 'http://0.0.0.0:8080/', 'http://[::ffff:192.0.2.1]/']) {
      expect(await resolveProxyUrl(new URL(target), 'system', undefined, system)).toBeUndefined();
    }
    for (const target of ['http://127.0.0.2:8081/', 'http://192.0.2.2/', 'http://localhost.example.test:8080/']) {
      expect((await resolveProxyUrl(new URL(target), 'system', undefined, system))?.hostname).toBe('proxy.example.com');
    }
    expect(await resolveProxyUrl(new URL('http://10.20.1.2'), 'system', undefined, { ...system, no_proxy: '0x0a.024.0.0/16' })).toBeUndefined();
  });

  it.each(['http:', 'https:'])('checks expiry before opening the forward %s proxy socket', async (protocol) => {
    const agent = createRequestAgent(new URL('http://target.test'), new URL(protocol + '//proxy.test:3128'), {}) as HttpProxyAgent<string>;
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    const connect = vi.spyOn(protocol === 'http:' ? net : tls, 'connect').mockImplementation(() => {
      throw new Error('unexpected socket');
    });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      pendingProxyConnections.set(request, {
        signal: new AbortController().signal, deadline: createRequestDeadline(100),
        onStart: () => { clock.mockReturnValue(101); }
      });
      await expect(agent.connect(request, { host: 'target.test', port: 80, secureEndpoint: false }))
        .rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(connect).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      connect.mockRestore();
      agent.destroy();
    }
  });

  it.each(['only', 'exclude'] as const)('matches KDE exception domains at label boundaries in %s mode', async (kdeBypass) => {
    const system = { http_proxy: 'http://proxy.test:3128',
      no_proxy: 'internal.test,port.test:8080,<local>,192.0.2.1,https://url.test,http://service.test:8181,http://invalid.test/path', kdeBypass };
    const route = (host: string) => resolveProxyRoute(new URL('http://' + host), 'system', undefined, system, {});
    for (const host of ['internal.test', 'api.internal.test', 'sub.port.test:8080', 'printer', '192.0.2.1', 'url.test', 'service.test:8181']) {
      await expect(route(host)).resolves.toMatchObject({ kind: kdeBypass === 'only' ? 'proxy' : 'direct' });
    }
    for (const host of ['notinternal.test', 'external.test', 'sub.port.test', '192.0.2.11', 'sub.url.test', 'service.test', 'invalid.test']) {
      await expect(route(host)).resolves.toMatchObject({ kind: kdeBypass === 'only' ? 'direct' : 'proxy' });
    }
    await expect(resolveProxyRoute(new URL('http://api.internal.test'), 'system', undefined,
      { ...system, kdeBypass: undefined }, {})).resolves.toMatchObject({ kind: 'proxy' });
  });

  it.each(['*', '*:8080', '*.test', 'host*'])('treats KDE %s literally without changing environment wildcard matching', async (no_proxy) => {
    const target = new URL('http://host.test:8080');
    const system = { http_proxy: 'http://proxy.test:3128', no_proxy };
    await expect(resolveProxyRoute(target, 'system', undefined, { ...system, kdeBypass: 'exclude' })).resolves.toMatchObject({ kind: 'proxy' });
    await expect(resolveProxyRoute(target, 'system', undefined, { ...system, kdeBypass: 'only' })).resolves.toMatchObject({ kind: 'direct' });
    if (no_proxy !== 'host*') {
      await expect(resolveProxyRoute(target, 'system', undefined, system)).resolves.toMatchObject({ kind: 'direct' });
    }
  });

  it.each(['http:', 'https:'])('stops before dialing a secure proxy if its context consumes the %s deadline', async (protocol) => {
    const agent = createRequestAgent(new URL(protocol + '//target.test'), new URL('https://proxy.test:8443'), {}) as HttpsProxyAgent<string>;
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    const context = tls.createSecureContext();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const connect = vi.spyOn(tls, 'connect').mockImplementation(() => { throw new Error('Unexpected TLS connection'); });
    const construct = vi.spyOn(http, 'ClientRequest').mockImplementation(function () { throw new Error('Unexpected CONNECT'); } as never);
    const prepare = vi.spyOn(tls, 'createSecureContext').mockImplementation(() => {
      clock.mockReturnValue(101);

      return context;
    });
    try {
      pendingProxyConnections.set(request, { signal: new AbortController().signal, deadline: createRequestDeadline(100), onStart: vi.fn() });
      await expect(agent.connect(request, { host: 'target.test', port: protocol === 'http:' ? 80 : 443,
        secureEndpoint: protocol === 'https:', secureContext: context })).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(prepare).toHaveBeenCalledOnce();
      expect(construct).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      construct.mockRestore();
      connect.mockRestore();
      clock.mockRestore();
      agent.destroy();
    }
  });

  it.each([false, true])('does not start CONNECT when TLS preparation consumes the deadline (throws=%s)', async (throws) => {
    const agent = createRequestAgent(new URL('https://target.test'), new URL('http://proxy.test:8080'), {}) as HttpsProxyAgent<string>;
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    const context = tls.createSecureContext();
    const construct = vi.spyOn(http, 'ClientRequest').mockImplementation(function () {
      throw new Error('unexpected CONNECT');
    } as never);
    vi.useFakeTimers({ toFake: ['performance'] });
    const prepare = vi.spyOn(tls, 'createSecureContext').mockImplementation(() => {
      vi.advanceTimersByTime(101);
      if (throws) throw new Error('TLS context setup failed');

      return context;
    });
    try {
      pendingProxyConnections.set(request, {
        signal: new AbortController().signal, deadline: createRequestDeadline(100), onStart: vi.fn()
      });
      const pending = agent.connect(request, { host: 'target.test', port: 443, secureEndpoint: true });
      await expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(prepare).toHaveBeenCalledOnce();
      expect(construct).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      prepare.mockRestore();
      construct.mockRestore();
      agent.destroy();
    }
  });

  it('keeps separate Set-Cookie headers after an informational CONNECT response', async () => {
    const proxy = http.createServer();
    const sockets = new Set<net.Socket>();
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    proxy.on('connect', (_request, socket) => socket.end([
      'HTTP/1.1 103 Early Hints', '', 'HTTP/1.1 407 Proxy Authentication Required',
      'Set-Cookie: first=1', 'set-cookie: second=2', '', ''
    ].join('\r\n')));
    let agent: HttpsProxyAgent<string> | undefined;
    let guard: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const target = new URL('https://target.test');
      const url = new URL('http://127.0.0.1:' + (proxy.address() as AddressInfo).port);
      agent = createRequestAgent(target, url, {}) as HttpsProxyAgent<string>;
      const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
      pendingProxyConnections.set(request, { signal: controller.signal, deadline: createRequestDeadline(2000), onStart: vi.fn() });
      const observed = vi.fn();
      agent.once('proxyConnect', observed);
      const assertion = expect(agent.connect(request, { host: target.hostname, port: 443, secureEndpoint: true }))
        .rejects.toMatchObject({ code: 'EPROXYCONNECT', status: 407 });
      await Promise.race([assertion, new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('CONNECT fixture did not settle')), 3000);
      })]);
      expect(observed.mock.calls[0][0].headers['set-cookie']).toEqual(['first=1', 'second=2']);
    } finally {
      clearTimeout(guard);
      controller.abort();
      agent?.destroy();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 6000);

  it.each(['ready', 'expired', 'cancelled', 'closed'])('holds a SOCKS tunnel until destination TLS is %s', async (outcome) => {
    const agent = createRequestAgent(new URL('https://target.test'), new URL('socks5h://proxy.test:1080'), {}) as SocksProxyAgent;
    const socket = new net.Socket();
    const tunnel = new net.Socket() as tls.TLSSocket;
    const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
    const negotiate = vi.spyOn(SocksClient, 'createConnection').mockResolvedValue({ socket });
    const secure = vi.spyOn(tls, 'connect').mockReturnValue(tunnel);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    const controller = new AbortController();
    try {
      pendingProxyConnections.set(request, { signal: controller.signal, deadline: createRequestDeadline(100), onStart: vi.fn() });
      const pending = agent.connect(request, { host: 'target.test', port: 443, secureEndpoint: true });
      const settled = vi.fn();
      void pending.then(settled, settled);
      socket.emit('connect');
      await vi.waitFor(() => expect(secure).toHaveBeenCalledOnce());
      expect(settled).not.toHaveBeenCalled();
      clock.mockReturnValue(outcome === 'expired' ? 101 : 99);
      if (outcome === 'cancelled') {
        controller.abort();
      } else if (outcome === 'closed') {
        tunnel.destroy();
      } else {
        tunnel.emit('secureConnect');
      }
      if (outcome === 'ready') {
        await boundedAssertion(expect(pending).resolves.toBe(tunnel), 'SOCKS TLS ready fixture did not settle');
        request.emit('socket', tunnel);
      } else {
        const error = outcome === 'cancelled' ? { name: 'AbortError' } : { code: outcome === 'expired' ? 'ECONNABORTED' : 'ECONNRESET' };
        await boundedAssertion(expect(pending).rejects.toMatchObject(error), 'SOCKS TLS failure fixture did not settle');
        expect(socket.destroyed).toBe(true);
        expect(tunnel.destroyed).toBe(true);
      }
    } finally {
      controller.abort();
      clock.mockRestore();
      secure.mockRestore();
      negotiate.mockRestore();
      connect.mockRestore();
      tunnel.destroy();
      socket.destroy();
      agent.destroy();
    }
  });

  it('does not start SOCKS destination TLS when creating the context exhausts the deadline', async () => {
    const agent = createRequestAgent(new URL('https://target.test'), new URL('socks5h://proxy.test:1080'), {}) as SocksProxyAgent;
    const socket = new net.Socket();
    const context = tls.createSecureContext();
    const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
    const negotiate = vi.spyOn(SocksClient, 'createConnection').mockResolvedValue({ socket });
    const secure = vi.spyOn(tls, 'connect').mockImplementation(() => { throw new Error('Unexpected ClientHello'); });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const prepare = vi.spyOn(tls, 'createSecureContext').mockImplementation(() => {
      clock.mockReturnValue(101);

      return context;
    });
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    try {
      pendingProxyConnections.set(request, { signal: new AbortController().signal, deadline: createRequestDeadline(100), onStart: vi.fn() });
      const pending = agent.connect(request, { host: 'target.test', port: 443, secureEndpoint: true });
      socket.emit('connect');
      await expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(prepare).toHaveBeenCalledOnce();
      expect(secure).not.toHaveBeenCalled();
      expect(socket.destroyed).toBe(true);
    } finally {
      prepare.mockRestore();
      clock.mockRestore();
      secure.mockRestore();
      negotiate.mockRestore();
      connect.mockRestore();
      socket.destroy();
      agent.destroy();
    }
  });

  it('stops before SOCKS negotiation if TCP connects after the deadline but before abort', async () => {
    const agent = createRequestAgent(new URL('http://target.test'), new URL('socks5h://proxy.test:1080'), {}) as SocksProxyAgent;
    const socket = new net.Socket();
    const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
    const negotiate = vi.spyOn(SocksClient, 'createConnection').mockRejectedValue(new Error('unexpected negotiation'));
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      pendingProxyConnections.set(request, {
        signal: new AbortController().signal, deadline: createRequestDeadline(100), onStart: vi.fn()
      });
      const pending = agent.connect(request, { host: 'target.test', port: 80, secureEndpoint: false });
      vi.advanceTimersByTime(101);
      socket.emit('connect');
      await expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(negotiate).not.toHaveBeenCalled();
      expect(socket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      connect.mockRestore();
      negotiate.mockRestore();
      socket.destroy();
      agent.destroy();
    }
  });

  it.each(['connect', 'negotiation'])('checks the SOCKS budget after %s even without a request deadline', async (stage) => {
    const agent = createRequestAgent(new URL('http://target.test'), new URL('socks5h://proxy.test:1080'), {}) as SocksProxyAgent;
    const socket = new net.Socket();
    const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const negotiate = vi.spyOn(SocksClient, 'createConnection').mockImplementation(async () => {
      clock.mockReturnValue(30_000);

      return { socket };
    });
    const request = Object.create(http.ClientRequest.prototype) as http.ClientRequest;
    try {
      pendingProxyConnections.set(request, { signal: new AbortController().signal, onStart: vi.fn() });
      const pending = agent.connect(request, { host: 'target.test', port: 80, secureEndpoint: false });
      clock.mockReturnValue(stage === 'connect' ? 30_000 : 10_000);
      socket.emit('connect');
      await expect(pending).rejects.toThrow('SOCKS proxy connection timed out');
      if (stage === 'connect') {
        expect(negotiate).not.toHaveBeenCalled();
      } else {
        expect(negotiate).toHaveBeenCalledWith(expect.objectContaining({ timeout: 20_000 }));
      }
      expect(socket.destroyed).toBe(true);
    } finally {
      clock.mockRestore();
      connect.mockRestore();
      negotiate.mockRestore();
      socket.destroy();
      agent.destroy();
    }
  });

  it('requests IPv4 DNS resolution for a local SOCKS4 lookup', async () => {
    const sockets = new Set<net.Socket>();
    let destination: number[] | undefined;
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      let bytes = Buffer.alloc(0);
      let connected = false;
      socket.on('data', (chunk) => {
        bytes = Buffer.concat([bytes, chunk]);
        if (!connected) {
          const end = bytes.indexOf(0, 8);
          if (end === -1) {
            return;
          }
          destination = Array.from(bytes.subarray(4, 8));
          bytes = bytes.subarray(end + 1);
          connected = true;
          socket.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
        }
        if (connected && bytes.includes(Buffer.from('\r\n\r\n'))) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });
    let agent: http.Agent | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const target = new URL('http://dual-stack.example.test/');
      agent = createRequestAgent(target, new URL('socks4://127.0.0.1:' + (proxy.address() as AddressInfo).port), {});
      const lookup = vi.fn((_host, options, callback) => {
        if (options.family === 4) {
          callback(null, '192.0.2.10', 4);
        } else {
          callback(null, '2001:db8::1', 6);
        }
      });
      const body = await new Promise<string>((resolve, reject) => {
        const request = http.get(target, { agent, lookup, signal: AbortSignal.timeout(3000) }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          response.on('error', reject);
          response.on('end', () => resolve(Buffer.concat(chunks).toString()));
        });
        request.on('error', reject);
        request.setTimeout(2000, () => request.destroy(new Error('SOCKS4 fixture timed out')));
      });
      expect(body).toBe('ok');
      expect(lookup).toHaveBeenCalledWith(target.hostname, expect.objectContaining({ family: 4, all: false }), expect.any(Function));
      expect(destination).toEqual([192, 0, 2, 10]);
    } finally {
      agent?.destroy();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 5000);

  it('accepts a system SOCKS proxy and preserves its DNS policy and authentication', async () => {
    const result = await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'socks5h://a%40b:x%3Ay@proxy.example.com:1080'
    });
    expect(result?.href).toBe('socks5h://a%40b:x%3Ay@proxy.example.com:1080');
  });

  it('normalizes Unicode system SOCKS hostnames without losing authentication', async () => {
    const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
      { https_proxy: 'socks5h://a%40b:x%3Ay@bücher.example:1080' });
    expect(route).toEqual({ kind: 'proxy', url: new URL('socks5h://a%40b:x%3Ay@xn--bcher-kva.example:1080') });
  });

  it('normalizes Unicode SOCKS PAC hostnames', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-idna-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "SOCKS5 bücher.example:1080"; }');
      const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
      expect(route).toEqual({ kind: 'proxy', url: new URL('socks5://xn--bcher-kva.example:1080') });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('uses unbracketed IPv6 socket hosts without modifying the SOCKS proxy URL', () => {
    for (const target of ['http://example.com', 'https://example.com']) {
      for (const proxyUrl of ['socks4://[::1]:1080', 'socks5h://user:secret@[::1]:1080', 'socks5://proxy.example.com:1080', 'socks5://127.0.0.1:1080']) {
        const proxy = new URL(proxyUrl);
        const agent = createRequestAgent(new URL(target), proxy, {}) as SocksProxyAgent;
        try {
          expect(agent).toBeInstanceOf(SocksProxyAgent);
          expect(agent.proxy.host).toBe(proxy.hostname === '[::1]' ? '::1' : proxy.hostname);
          expect(agent.proxy.port).toBe(1080);
          expect(proxy.href).toBe(proxyUrl);
          expect(agent.protocol).toBe(new URL(target).protocol);
        } finally {
          agent.destroy();
        }
      }
    }
  });

  it('accepts an omitted scheme and default port', async () => {
    const result = await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, { http_proxy: 'proxy.example.com' });
    expect(result?.href).toBe('http://proxy.example.com/');
  });

  it('uses shared bypass semantics for exact hosts, wildcards, ports and IPv6', async () => {
    const config = { hostname: 'proxy.example.com' };
    const resolve = (target: string, bypassProxy: string | string[]) =>
      resolveProxyUrl(new URL(target), 'on', { ...config, bypassProxy });
    expect(await resolve('https://example.com', ['example.com:443'])).toBeUndefined();
    expect(await resolve('http://example.com', 'example.com:443')).toBeDefined();
    expect(await resolve('https://a.internal.com', '*.internal.com')).toBeUndefined();
    expect(await resolve('https://notinternal.com', '*.internal.com')).toBeDefined();
    expect(await resolve('http://[::1]:8080', '[::1]:8080')).toBeUndefined();
    expect(await resolve('http://example.com', '*')).toBeUndefined();
  });

  it('uses the shared PAC resolver for each destination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-proxy-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { return host === "direct.example.com" ? "DIRECT" : "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(pacPath).href };
      expect((await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, system))?.href)
        .toBe('http://proxy.example.com:8080/');
      expect(await resolveProxyRoute(new URL('http://direct.example.com'), 'system', undefined, system)).toEqual({ kind: 'direct' });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('reloads a repaired PAC after initialization failure but caches successful DIRECT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-repair-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      const system = { pac_url: pathToFileURL(pacPath).href };
      const target = new URL('http://repair.test');
      await writeFile(pacPath, 'function FindProxyForURL( {');
      expect(await resolveProxyRoute(target, 'system', undefined, system)).toEqual({ kind: 'direct' });
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect((await resolveProxyUrl(target, 'system', undefined, system))?.href).toBe('http://proxy.example.com:8080/');

      const directPath = join(directory, 'direct.pac');
      const directSystem = { pac_url: pathToFileURL(directPath).href };
      await writeFile(directPath, 'function FindProxyForURL() { return "DIRECT"; }');
      expect(await resolveProxyRoute(target, 'system', undefined, directSystem)).toEqual({ kind: 'direct' });
      await writeFile(directPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect(await resolveProxyRoute(target, 'system', undefined, directSystem)).toEqual({ kind: 'direct' });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15000);

  it.each(['success', 'cancel', 'timeout'] as const)('keeps the PAC budget active during worker termination (%s)', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-termination-'));
    const first = workers.length;
    const controller = new AbortController();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      const pending = resolveProxyRoute(new URL('http://termination.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal, createRequestDeadline(mode === 'timeout' ? 2000 : 8000));
      const result = mode === 'success'
        ? expect(pending).resolves.toMatchObject({ kind: 'proxy', url: new URL('http://proxy.example.com:8080/') })
        : expect(pending).rejects.toMatchObject({ code: mode === 'cancel' ? AxiosError.ERR_CANCELED : AxiosError.ECONNABORTED });
      await Promise.all([
        result,
        vi.waitFor(() => expect(terminationGate.started).toBe(true), { timeout: 3000 }).then(async () => {
          if (mode === 'cancel') {
            controller.abort();
            await boundedAssertion(result);
          } else if (mode === 'timeout') {
            clock.mockReturnValue(2001);
            // The real scheduled timer must expire before the gate opens.
            await Promise.race([result, new Promise<never>((_, reject) => {
              const timer = setTimeout(() => reject(new Error('Deadline did not settle with termination pending')), 3000);
              void result.then(() => clearTimeout(timer), () => clearTimeout(timer));
            })]);
          }
          release();
        })
      ]);
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      clock.mockRestore();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('propagates PAC cancellation before a delayed termination settles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-cancel-cleanup-'));
    const first = workers.length;
    const controller = new AbortController();
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL() { while (true) {} }');
      const pending = resolveProxyRoute(new URL('http://cancel-cleanup.test'), 'system', undefined,
        { pac_url: pathToFileURL(file).href }, {}, controller.signal);
      const assertion = expect(pending).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      await vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 3000 });
      controller.abort();
      await vi.waitFor(() => expect(terminationGate.started).toBe(true));
      await boundedAssertion(assertion);
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('evicts a failed PAC before cancellation during termination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-failed-cleanup-'));
    const first = workers.length;
    const controller = new AbortController();
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const file = join(directory, 'proxy.pac');
      const system = { pac_url: pathToFileURL(file).href };
      const target = new URL('http://repair-cleanup.test');
      await writeFile(file, 'function FindProxyForURL( {');
      const pending = resolveProxyRoute(target, 'system', undefined, system, {}, controller.signal);
      const assertion = expect(pending).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      await vi.waitFor(() => expect(terminationGate.started).toBe(true), { timeout: 3000 });
      controller.abort();
      await boundedAssertion(assertion);
      release();
      terminationGate.wait = undefined;
      await writeFile(file, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect((await resolveProxyUrl(target, 'system', undefined, system))?.href).toBe('http://proxy.example.com:8080/');
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15000);

  it.each([2500, 0])('terminates a non-yielding PAC worker with request timeout %d', async (timeout) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-timeout-'));
    const first = workers.length;
    const controller = new AbortController();
    try {
      const pacPath = join(directory, 'infinite.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { while (true) {} }');
      const pending = resolveProxyRoute(new URL('https://deadline.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal, createRequestDeadline(timeout));
      const failed = expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.all([
        failed,
        vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 2000 })
      ]);
      await vi.waitFor(() => expect(workers[first].exited).toBe(true));
    } finally {
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('uses explicit DIRECT when a worker exits before returning a directive', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-exit-'));
    const first = workers.length;
    const controller = new AbortController();
    try {
      const pacPath = join(directory, 'infinite.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { while (true) {} }');
      const pending = resolveProxyRoute(new URL('https://early-exit.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal);
      const result = expect(pending).resolves.toEqual({ kind: 'direct' });
      await Promise.all([
        result,
        vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 2000 })
          .then(() => workers[first].worker.terminate())
      ]);
    } finally {
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('retries QuickJS descriptor exhaustion without selecting DIRECT or evicting the script', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-wasm-'));
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(file).href };
      await expect(resolveProxyRoute(new URL('http://wasm-failure.test'), 'system', undefined, system))
        .rejects.toMatchObject({ code: 'EBUSY' });
      await rm(file);
      await expect(resolveProxyRoute(new URL('http://retry.test'), 'system', undefined, system))
        .resolves.toMatchObject({ kind: 'proxy', url: new URL('http://proxy.example.com:8080/') });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('keeps PAC evaluation memory failures retryable without evicting the initialized script', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-memory-'));
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, [
        'function FindProxyForURL(url, host) {',
        '  if (host === "retry.test") { return "PROXY proxy.example.com:8080"; }',
        '  var error = new Error("out of memory"); error.name = "InternalError"; throw error;',
        '}'
      ].join('\n'));
      const system = { pac_url: pathToFileURL(file).href };
      await expect(resolveProxyRoute(new URL('http://memory.test'), 'system', undefined, system))
        .rejects.toMatchObject({ code: 'EBUSY' });
      await rm(file);
      await expect(resolveProxyRoute(new URL('http://retry.test'), 'system', undefined, system))
        .resolves.toMatchObject({ kind: 'proxy' });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.each(['ENOMEM', 'EAI_MEMORY', 'EAI_AGAIN', 'ENOTFOUND'])('distinguishes retryable PAC DNS failures from ordinary missing DNS (%s)', async (code) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-dns-'));
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL(url, host) { return dnsResolve(host) ? "PROXY proxy.test:8080" : "DIRECT"; }');
      const pending = resolveProxyRoute(new URL('http://pac-dns-' + code.toLowerCase() + '.test'), 'system', undefined,
        { pac_url: pathToFileURL(file).href });
      if (code === 'ENOTFOUND') {
        await expect(pending).resolves.toEqual({ kind: 'direct' });
      } else if (code === 'EAI_AGAIN') {
        await expect(pending).rejects.toMatchObject({ code });
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'EBUSY' });
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it.each(['EMFILE', 'ENOBUFS', 'wrapped-EMFILE', 'wrapped-ENOBUFS', 'success'])('observes the shared PAC myIpAddress interface lookup (%s)', async (code) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-interface-'));
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL(url, host) { return myIpAddress() === "192.0.2.123" ? "PROXY proxy.test:8080" : "DIRECT"; }');
      const pending = resolveProxyRoute(new URL('http://pac-interface-' + code.toLowerCase() + '.test'), 'system', undefined,
        { pac_url: pathToFileURL(file).href });
      if (code === 'success') {
        await expect(pending).resolves.toMatchObject({ kind: 'proxy' });
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'EBUSY' });
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('does not select DIRECT when worker creation fails from resource exhaustion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-worker-startup-'));
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(file).href };
      const target = new URL('http://startup.test');
      startupFailure.code = 'ERR_WORKER_INIT_FAILED';
      await expect(resolveProxyRoute(target, 'system', undefined, system)).rejects.toMatchObject({ code: 'EBUSY' });
      startupFailure.code = '';
      await expect(resolveProxyRoute(target, 'system', undefined, system)).resolves.toMatchObject({ kind: 'proxy' });
    } finally {
      startupFailure.code = '';
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('rejects excess concurrent PAC workers and admits a retry after an actual exit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-worker-limit-'));
    const first = workers.length;
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    let settlements: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let releaseTermination!: () => void;
    beforeTerminationGate.started = false;
    beforeTerminationGate.wait = new Promise<void>((resolve) => { releaseTermination = resolve; });
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL(url, host) { if (host !== "retry.test") { while (true) {} } return "DIRECT"; }');
      const system = { pac_url: pathToFileURL(file).href };
      const pending = controllers.map((controller, index) =>
        resolveProxyRoute(new URL('http://blocked-' + index + '.test'), 'system', undefined, system, {}, controller.signal));
      settlements = Promise.allSettled(pending);
      await vi.waitFor(() => {
        expect(workers.slice(first)).toHaveLength(4);
        expect(workers.slice(first).every(({ online, exited }) => online && !exited)).toBe(true);
      }, { timeout: 3000 });
      const retry = new URL('http://retry.test');
      await expect(resolveProxyRoute(retry, 'system', undefined, system)).rejects.toMatchObject({ code: 'EBUSY' });
      expect(workers.slice(first)).toHaveLength(4);
      controllers[0].abort();
      await vi.waitFor(() => expect(beforeTerminationGate.started).toBe(true));
      await boundedAssertion(expect(pending[0]).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED }));
      expect(workers.slice(first).every(({ exited }) => !exited)).toBe(true);
      await expect(resolveProxyRoute(retry, 'system', undefined, system)).rejects.toMatchObject({ code: 'EBUSY' });
      expect(workers.slice(first)).toHaveLength(4);
      releaseTermination();
      beforeTerminationGate.wait = undefined;
      await vi.waitFor(() => expect(workers.slice(first).some(({ exited }) => exited)).toBe(true));
      await expect(resolveProxyRoute(retry, 'system', undefined, system)).resolves.toEqual({ kind: 'direct' });
      expect(workers.slice(first)).toHaveLength(5);
    } finally {
      releaseTermination();
      beforeTerminationGate.wait = undefined;
      controllers.forEach((controller) => controller.abort());
      await settlements;
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15000);

  it('cancels one PAC evaluation without canceling another', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-cancel-'));
    const controller = new AbortController();
    const first = workers.length;
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { if (host === "stalled.test") { while (true) {} } return "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(pacPath).href };
      evaluationGate.url = 'http://other.test/';
      const gate = new Int32Array(new SharedArrayBuffer(4));
      evaluationGate.buffer = gate.buffer as SharedArrayBuffer;
      const stalled = resolveProxyUrl(new URL('http://stalled.test'), 'system', undefined, system, {}, controller.signal);
      const canceled = expect(stalled).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      const successful = resolveProxyUrl(new URL('http://other.test'), 'system', undefined, system, {}, undefined,
        createRequestDeadline(8000));
      const sibling = expect(successful).resolves.toMatchObject({ href: 'http://proxy.example.com:8080/' });
      await Promise.all([
        canceled,
        sibling,
        vi.waitFor(() => {
          expect(workers.slice(first).find(({ url }) => url === 'http://stalled.test/')?.online).toBe(true);
          expect(workers.slice(first).find(({ url }) => url === 'http://other.test/')?.online).toBe(true);
        }, { timeout: 2000 }).then(async () => {
          controller.abort();
          await canceled;
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        })
      ]);
      await vi.waitFor(() => expect(workers.slice(first).find(({ url }) => url === 'http://stalled.test/')?.exited).toBe(true));
    } finally {
      evaluationGate.url = '';
      evaluationGate.buffer = undefined;
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 12000);

  it('returns authenticated PAC directives without constructing a routing agent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-auth-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY user:secret@proxy.example.com:8080; DIRECT"; }');
      const proxy = await resolveProxyUrl(new URL('http://example.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
      expect(proxy?.href).toBe('http://user:secret@proxy.example.com:8080/');
      const agent = createRequestAgent(new URL('http://example.test'), proxy, {});
      try {
        expect((agent as unknown as { proxy: URL }).proxy.href).toBe('http://proxy.example.com:8080/');
      } finally {
        agent.destroy();
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('retries temporary PAC DNS failures without routing DIRECT until an ordinary 404', async () => {
    const get = vi.spyOn(axios, 'get').mockRejectedValueOnce(new AxiosError('temporary', 'EAI_AGAIN'))
      .mockResolvedValueOnce({ status: 404, data: Readable.from([]) });
    const route = () => resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
      { pac_url: 'https://temporary-dns.test/proxy.pac' });
    try {
      await expect(route()).rejects.toMatchObject({ code: 'EAI_AGAIN' });
      await expect(route()).resolves.toEqual({ kind: 'direct' });
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      get.mockRestore();
    }
  });

  it('shares one HTTP PAC download across requests while evaluating each destination', async () => {
    let downloads = 0;
    const server = http.createServer((_req, res) => {
      downloads++;
      res.end('function FindProxyForURL(url, host) { return host === "direct.test" ? "DIRECT" : "PROXY proxy.example.com:8080"; }');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const system = { pac_url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/proxy.pac' };
      const resolve = (url: string) => resolveProxyUrl(new URL(url), 'system', undefined, system, {}, undefined, createRequestDeadline(8000));
      const [direct, proxied] = await Promise.all([resolve('http://direct.test'), resolve('https://proxied.test')]);
      expect(direct).toBeUndefined();
      expect(proxied?.href).toBe('http://proxy.example.com:8080/');
      expect((await resolve('http://another.test'))?.href).toBe('http://proxy.example.com:8080/');
      expect(downloads).toBe(1);
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 12000);

  it.each(['PROXY user%zz:pw@proxy.example:8080', 'PROXY user:pw%zz@proxy.example:8080', 'PROXY proxy.example:0', 'PROXY proxy.example:8080/path', 'PROXY proxy.example:8080/config/..', 'PROXY proxy.example:8080/%2e%2e'])(
    'uses explicit DIRECT for an invalid PAC directive %s', async (directive) => {
      const directory = await mkdtemp(join(tmpdir(), 'bruno-invalid-pac-'));
      try {
        const pacPath = join(directory, 'proxy.pac');
        await writeFile(pacPath, 'function FindProxyForURL() { return ' + JSON.stringify(directive) + '; }');
        const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
          { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
        expect(route).toEqual({ kind: 'direct' });
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }, 10000
  );

  it('falls back to direct routing when an OS PAC file is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-proxy-'));
    try {
      const system = {
        pac_url: pathToFileURL(join(directory, 'missing.pac')).href,
        http_proxy: 'http://proxy.example.com:8080',
        https_proxy: 'http://proxy.example.com:8080'
      };
      for (const target of ['http://example.com', 'https://example.com']) {
        expect(await resolveProxyRoute(new URL(target), 'system', undefined, system)).toEqual({ kind: 'direct' });
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('keeps HTTP proxy agent URLs free of credentials while preserving the auth hook', () => {
    const proxy = new URL('http://a%40b:x%3Ay@proxy.example.com:8080');
    for (const target of ['http://example.com', 'https://example.com']) {
      const agent = createRequestAgent(new URL(target), proxy, {});
      try {
        const routed = agent as unknown as { proxy: URL; proxyHeaders: () => Record<string, string> };
        expect(routed.proxy.href).toBe('http://proxy.example.com:8080/');
        expect(routed.proxyHeaders()).toEqual({
          'Proxy-Authorization': 'Basic ' + Buffer.from('a@b:x:y').toString('base64')
        });
        expect(proxy.username).toBe('a%40b');
      } finally {
        agent.destroy();
      }
    }
  });

  it('applies SSL verification policy to the HTTPS proxy without sharing destination client credentials', () => {
    const proxy = new URL('https://proxy.example.com');
    for (const target of ['http://example.com', 'https://example.com']) {
      const agent = createRequestAgent(new URL(target), proxy, {
        rejectUnauthorized: false, ca: 'proxy-ca', cert: 'client-cert', key: 'client-key'
      });
      try {
        const { connectOpts } = agent as unknown as { connectOpts: Record<string, unknown> };
        expect(connectOpts).toMatchObject({ rejectUnauthorized: false, ca: 'proxy-ca' });
        expect(connectOpts).not.toHaveProperty('cert');
        expect(connectOpts).not.toHaveProperty('key');
      } finally {
        agent.destroy();
      }
    }
  });

  it('rejects incomplete or malformed manual endpoints rather than routing directly', async () => {
    for (const config of [
      { hostname: ' ' }, { hostname: 'proxy.example.com:8080' }, { hostname: 'proxy.example.com/path' },
      { hostname: 'user@proxy.example.com' }, { hostname: '[::1]:80' }, { hostname: 'proxy.example.com', port: 0 },
      { hostname: 'proxy.example.com', port: 65536 }, { hostname: 'proxy.example.com', port: 1.5 },
      { hostname: 'proxy.example.com', port: '80/other' }
    ]) {
      await expect(resolveProxyUrl(new URL('http://example.com'), 'on', config)).rejects.toThrow('Invalid proxy configuration');
    }
  });

  it('sets SNI for DNS-named HTTPS proxies only, including forward and CONNECT agents', () => {
    for (const target of ['http://example.com', 'https://example.com']) {
      for (const hostname of ['proxy.example.com', '127.0.0.1', '[::1]']) {
        const agent = createRequestAgent(new URL(target), new URL('https://' + hostname), {});
        try {
          const { connectOpts } = agent as unknown as { connectOpts: Record<string, unknown> };
          expect(connectOpts.servername).toBe(hostname === 'proxy.example.com' ? hostname : undefined);
        } finally {
          agent.destroy();
        }
      }
    }
  });

  it.each(['http://proxy.example:8080/proxy.pac', 'http://proxy.example:8080/?q=1', 'http://proxy.example:8080/#fragment', 'http://proxy.example:8080/config/..', 'proxy.example:8080/%2e%2e'])(
    'rejects non-authority system proxy endpoint %s', async (endpoint) => {
      await expect(resolveProxyRoute(new URL('https://example.test'), 'system', undefined, {
        https_proxy: endpoint
      })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
    }
  );

  it('does not reinterpret a long internal run of dots as a valid bypass suffix', async () => {
    const system = { https_proxy: 'http://proxy.example:8080', no_proxy: '*localhost' + '.'.repeat(32_768) + 'invalid' };
    const route = await resolveProxyRoute(new URL('https://localhost'), 'system', undefined, system);
    expect(route.kind).toBe('proxy');
  });

  it('rejects malformed proxies without including credentials in the error', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'ftp://user:secret@proxy'
    })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {
      protocol: 'socks5', hostname: 'proxy.example.com', port: -1
    })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
  });
});
