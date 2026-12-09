import { describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import https from 'https';
import http from 'http';
import type { AddressInfo } from 'net';
import { proxyTestTls } from './proxy-test-tls.fixture';
import { getPacScript } from './pac-script-cache';

describe('PAC download cache', () => {
  it('deduplicates concurrent downloads, expires using monotonic time and retries failures', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const get = vi.spyOn(axios, 'get').mockResolvedValueOnce({ data: 'first' })
      .mockRejectedValueOnce(new Error('download failed')).mockResolvedValueOnce({ data: 'second' });
    const source = 'http://cache-ttl.example.test/proxy.pac';
    try {
      const results = await Promise.all([getPacScript(source, {}), getPacScript(source, {})]);
      expect(results).toEqual(['first', 'first']);
      expect(get).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      expect(await getPacScript(source, {})).toBe('first');
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(await getPacScript(source, {})).toBeUndefined();
      expect(await getPacScript(source, {})).toBe('second');
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      get.mockRestore();
      vi.useRealTimers();
    }
  });

  it('applies the configured TLS trust after an HTTP-to-HTTPS redirect', async () => {
    const script = 'function FindProxyForURL() { return "DIRECT"; }';
    const secure = https.createServer(proxyTestTls, (_req, res) => res.end(script));
    const plain = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://127.0.0.1:' + (secure.address() as AddressInfo).port + '/proxy.pac' });
      res.end();
    });
    await new Promise<void>(resolve => secure.listen(0, '127.0.0.1', resolve));
    try {
      await new Promise<void>(resolve => plain.listen(0, '127.0.0.1', resolve));
      const source = 'http://127.0.0.1:' + (plain.address() as AddressInfo).port + '/proxy.pac';
      expect(await getPacScript(source, { rejectUnauthorized: true })).toBeUndefined();
      expect(await getPacScript(source, { rejectUnauthorized: true, ca: proxyTestTls.cert })).toBe(script);
      expect(await getPacScript(source, { rejectUnauthorized: false })).toBe(script);
    } finally {
      plain.closeAllConnections();
      secure.closeAllConnections();
      await Promise.all([
        new Promise<void>(resolve => plain.close(() => resolve())),
        new Promise<void>(resolve => secure.close(() => resolve()))
      ]);
    }
  }, 10000);

  it('separates TLS trust policies', async () => {
    const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: 'script' });
    const source = 'https://cache-tls.example.test/proxy.pac';
    try {
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: true });
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: false });
      await getPacScript(source, { ca: 'ca-two', rejectUnauthorized: true });
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: true });
      expect(get).toHaveBeenCalledTimes(3);
      const agents = get.mock.calls.map(([, config]) => config.httpsAgent as https.Agent);
      expect(agents.map(agent => agent.options.rejectUnauthorized)).toEqual([true, false, true]);
      expect(agents.map(agent => agent.options.ca)).toEqual(['ca-one', 'ca-one', 'ca-two']);
      for (const [, config] of get.mock.calls) {
        expect(config).toMatchObject({ proxy: false, timeout: 5000, maxRedirects: 3, responseType: 'text' });
      }
    } finally {
      get.mockRestore();
    }
  });
});
