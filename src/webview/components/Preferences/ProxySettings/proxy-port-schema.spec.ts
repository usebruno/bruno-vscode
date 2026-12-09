import { describe, expect, it } from 'vitest';
import { proxyPortSchema } from './proxy-port-schema';

describe('proxy port validation', () => {
  it.each(['', null])('maps an omitted port (%s) to null', async (value) => {
    expect(await proxyPortSchema.validate(value)).toBeNull();
  });

  it.each([1, 443, '8080', 65535])('preserves valid port %s', async (value) => {
    expect(await proxyPortSchema.validate(value)).toBe(Number(value));
  });

  it.each([0, '0', -1, 65536, 1.5, 'invalid'])('rejects invalid port %s', async (value) => {
    await expect(proxyPortSchema.validate(value)).rejects.toThrow();
  });
});
