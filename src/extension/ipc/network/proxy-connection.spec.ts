import { describe, expect, it, vi } from 'vitest';
import { classifyProxyConnectionFailure } from './proxy-connection';
import { createRequestDeadline } from './request-lifecycle';

describe('proxy connection failure observation', () => {
  it.each([99, 100, 101])('classifies an error at %i ms before the timer callback', (elapsed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const deadline = createRequestDeadline(100);
      const original = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      clock.mockReturnValue(elapsed);
      const failure = classifyProxyConnectionFailure(original, undefined, deadline);
      if (elapsed < 100) {
        expect(failure).toBe(original);
      } else {
        expect(failure).toMatchObject({ code: 'ECONNABORTED' });
      }
      const controller = new AbortController();
      const reason = new Error('cancelled');
      controller.abort(reason);
      expect(classifyProxyConnectionFailure(original, controller.signal, deadline)).toBe(reason);
    } finally {
      clock.mockRestore();
    }
  });
});
