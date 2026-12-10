import { describe, expect, it, vi } from 'vitest';
import { confirmWindowsBypass, discoverSystemProxy } from './system-proxy-discovery';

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

describe('Windows bypass provenance', () => {
  it('confirms active WinINet overrides without interpreting registry NO_PROXY as native rules', async () => {
    const native = '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    proxy:8080\n    ProxyOverride    REG_SZ    printer*;10.*';
    const read = vi.fn(async () => native);
    await expect(confirmWindowsBypass('10.*,printer*', read)).resolves.toBe(true);
    await expect(confirmWindowsBypass('other*', read)).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('recognizes an active WinHTTP bypass but rejects ambiguous environment-only values', async () => {
    const direct = '    ProxyEnable    REG_DWORD    0x0';
    const read = vi.fn(async (command: string) => command === 'reg' ? direct :
      '    Proxy Server(s) : proxy:8080\n    Bypass List : printer*');
    await expect(confirmWindowsBypass('printer*', read)).resolves.toBe(true);
    await expect(confirmWindowsBypass('other*', read)).resolves.toBe(false);
    await expect(confirmWindowsBypass('printer*', async () => undefined)).resolves.toBe(false);
  });
});
