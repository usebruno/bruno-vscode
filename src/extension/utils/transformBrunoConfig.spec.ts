import { describe, expect, it } from 'vitest';
import { transformBrunoConfigAfterRead } from './transformBrunoConfig';

describe('legacy proxy migration', () => {
  it.each([0, 1, 65535, null, undefined])('preserves the saved manual default and explicit ports (%s)', async (port) => {
    const config = { hostname: 'proxy.test', port };
    const result = await transformBrunoConfigAfterRead({ proxy: { inherit: false, config } }, '.');
    expect(result.proxy).toEqual({ inherit: false, config: { hostname: 'proxy.test', port: port === 0 ? null : port } });
  });

  it.each([0, 8080, null, undefined])('migrates legacy port %s without treating zero as an endpoint', async (port) => {
    const result = await transformBrunoConfigAfterRead({ proxy: { enabled: true, hostname: 'proxy.test', port } }, '.');
    expect(result.proxy).toMatchObject({ config: { port: port === 0 ? null : port ?? null } });
  });
});
