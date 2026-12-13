import { describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import { savePreferences, setExtensionContext } from './preferences';

describe('saving a manual proxy hostname', () => {
  it('accepts empty and padded valid hosts, and rejects malformed active hosts before saving', async () => {
    const update = vi.fn();
    setExtensionContext({ globalState: { update } } as unknown as ExtensionContext);
    const save = (hostname: string, inherit = false) => savePreferences({ proxy: { inherit, config: { hostname } } });
    try {
      for (const host of ['', '  proxy.example  ', '[::1]', '::1']) {
        await save(host);
      }
      for (const host of ['   ', 'user@proxy.test', 'proxy.test:80', 'proxy.test/path']) {
        await expect(save(host)).rejects.toThrow('Specify a valid proxy hostname');
      }
      await save('   ', true);
      expect(update).toHaveBeenCalledTimes(5);
    } finally {
      setExtensionContext(undefined);
    }
  });
});
