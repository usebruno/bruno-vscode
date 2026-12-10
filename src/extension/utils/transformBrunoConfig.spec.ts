import { describe, expect, it } from 'vitest';
import { transformBrunoConfigAfterRead } from './transformBrunoConfig';

describe('legacy proxy migration', () => {
  it.each([0, 8080, null, undefined])('preserves explicit port %s and defaults missing values', async (port) => {
    const result = await transformBrunoConfigAfterRead({ proxy: { enabled: true, hostname: 'proxy.test', port } }, '.');
    expect(result.proxy).toMatchObject({ config: { port: port ?? null } });
  });
});
