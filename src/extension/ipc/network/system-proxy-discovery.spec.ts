import { describe, expect, it, vi } from 'vitest';
import { discoverSystemProxy } from './system-proxy-discovery';

describe('system proxy discovery environment boundary', () => {
  it('normalizes blank overrides only during the synchronous shared capture', async () => {
    vi.stubEnv('http_proxy', '  ');
    vi.stubEnv('no_proxy', ', ; ');
    try {
      const result = discoverSystemProxy(async () => {
        expect(process.env.http_proxy).toBe('');
        expect(process.env.no_proxy).toBe('');
        return { http_proxy: 'http://os-proxy.test:8080' };
      });
      expect(process.env.http_proxy).toBe('  ');
      expect(process.env.no_proxy).toBe(', ; ');
      await expect(result).resolves.toEqual({ http_proxy: 'http://os-proxy.test:8080' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
