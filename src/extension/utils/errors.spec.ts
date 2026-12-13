import { describe, expect, it } from 'vitest';
import { AxiosError } from 'axios';
import { toScriptNetworkError } from './errors';

describe('collection network error boundary', () => {
  it('retains failure diagnostics without exposing any transport object', () => {
    const password = 'private-proxy-password';
    const cause = Object.assign(new Error('SOCKS negotiation failed'), {
      options: { proxy: { password } }
    });
    const original = Object.assign(new AxiosError('SOCKS negotiation failed', AxiosError.ERR_NETWORK), {
      config: { httpAgent: { proxy: { password } } },
      request: { socket: { password } },
      response: { request: { socket: { password } } },
      cause
    });
    const safe = toScriptNetworkError(original, original.message);
    expect(safe).toBeInstanceOf(Error);
    expect(safe).toMatchObject({ name: original.name, message: original.message, code: AxiosError.ERR_NETWORK });
    for (const property of ['config', 'request', 'cause', 'options', 'response']) {
      expect(safe).not.toHaveProperty(property);
    }
    expect(safe.message).not.toContain(password);
    expect(safe.stack).not.toContain(password);
    expect(JSON.stringify(safe)).not.toContain(password);
    expect(safe.stack).not.toBe(original.stack);
  });
});
