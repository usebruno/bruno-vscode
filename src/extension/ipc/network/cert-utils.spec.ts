import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import { createRequestDeadline, waitForRequestRead } from './request-lifecycle';
import { getCertsAndProxyConfig } from './cert-utils';

const preferences = vi.hoisted(() => ({
  verifyTls: true,
  useCustomCa: false,
  customCaPath: null as string | null,
  clientCerts: [] as object[] | string,
  collectionProxy: undefined as unknown,
  globalProxy: { disabled: true } as { disabled?: boolean; inherit?: boolean }
}));

vi.mock('../../store/preferences', () => ({
  preferencesUtil: {
    shouldVerifyTls: () => preferences.verifyTls,
    shouldUseCustomCaCertificate: () => preferences.useCustomCa,
    getCustomCaCertificateFilePath: () => preferences.customCaPath,
    shouldKeepDefaultCaCertificates: () => true,
    getGlobalProxyConfig: () => preferences.globalProxy
  }
}));

vi.mock('../../store/bruno-config', () => ({
  getBrunoConfig: () => ({ proxy: preferences.collectionProxy, clientCertificates: { certs: preferences.clientCerts } })
}));

const certsAndProxyConfig = (signal?: AbortSignal) => getCertsAndProxyConfig({
  signal,
  collectionUid: 'collection',
  collection: {},
  request: { url: 'https://example.com' },
  envVars: {},
  runtimeVariables: {},
  processEnvVars: {},
  collectionPath: '/collection',
  globalEnvironmentVariables: {}
});

describe('getCertsAndProxyConfig TLS settings', () => {
  beforeEach(() => {
    preferences.verifyTls = true;
    preferences.useCustomCa = false;
    preferences.customCaPath = null;
    preferences.collectionProxy = undefined;
    preferences.globalProxy = { disabled: true };
  });

  it('accepts a legacy empty client certificate list without disabling TLS verification', async () => {
    preferences.clientCerts = '';
    try {
      await expect(certsAndProxyConfig()).resolves.toMatchObject({ proxyMode: 'off' });
    } finally {
      preferences.clientCerts = [];
    }
  });

  it('retains the proxy selection captured with TLS policy during certificate reads', async () => {
    vi.stubEnv('NODE_EXTRA_CA_CERTS', 'snapshot.pem');
    let finish!: (data: Buffer<ArrayBuffer>) => void;
    const deferred = new Promise<Buffer<ArrayBuffer>>((resolve) => { finish = resolve; });
    const read = vi.spyOn(fs.promises, 'readFile').mockReturnValue(deferred);
    try {
      preferences.globalProxy = { disabled: false, inherit: true };
      const pending = certsAndProxyConfig();
      expect(read).toHaveBeenCalledWith('snapshot.pem', expect.anything());
      preferences.globalProxy.disabled = true;
      preferences.collectionProxy = { disabled: true };
      finish(Buffer.from('cert'));
      await expect(pending).resolves.toMatchObject({ proxyMode: 'system' });
      await expect(certsAndProxyConfig()).resolves.toMatchObject({ proxyMode: 'off' });
    } finally {
      finish(Buffer.alloc(0));
      read.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(['cert', 'key', 'pfx', 'custom', 'extra'])('interrupts a pending %s read at the request deadline', async (field) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const stopped = vi.fn();
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (path, options) => {
      if (String(path).endsWith(field + '.pem')) {
        return new Promise<Buffer>((_, reject) => {
          const { signal } = options as { signal: AbortSignal };
          signal.addEventListener('abort', () => {
            stopped();
            reject(signal.reason);
          }, { once: true });
        });
      }

      return Buffer.from('cert');
    });
    try {
      preferences.verifyTls = field === 'custom' || field === 'extra';
      preferences.useCustomCa = field === 'custom';
      preferences.customCaPath = 'custom.pem';
      vi.stubEnv('NODE_EXTRA_CA_CERTS', 'extra.pem');
      preferences.clientCerts = [{
        domain: 'example.com', type: field === 'pfx' ? 'pfx' : 'cert',
        certFilePath: 'cert.pem', keyFilePath: 'key.pem', pfxFilePath: 'pfx.pem'
      }];
      const pending = waitForRequestRead(certsAndProxyConfig, controller.signal, createRequestDeadline(100));
      const result = expect(pending).rejects.toMatchObject({ code: 'ECONNABORTED' });
      await vi.advanceTimersByTimeAsync(100);
      await result;
      expect(stopped).toHaveBeenCalledOnce();
      expect(controller.signal.aborted).toBe(false);
    } finally {
      controller.abort();
      preferences.clientCerts = [];
      read.mockRestore();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it('shares extra CA reads across callers with independent cancellation and reloads after settlement', async () => {
    vi.stubEnv('NODE_EXTRA_CA_CERTS', 'extra.pem');
    let release!: (data: Buffer) => void;
    const read = vi.spyOn(fs.promises, 'readFile')
      .mockImplementationOnce(() => new Promise<Buffer>((resolve) => { release = resolve; }))
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      .mockResolvedValueOnce(Buffer.from('new extra'));
    const caller = new AbortController();
    try {
      const first = certsAndProxyConfig(caller.signal);
      const others = [certsAndProxyConfig(), certsAndProxyConfig()];
      expect(read).toHaveBeenCalledOnce();
      caller.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect((read.mock.calls[0][1] as { signal: AbortSignal }).signal.aborted).toBe(false);
      release(Buffer.from('old extra'));
      for (const result of await Promise.all(others)) {
        expect(result.httpsAgentRequestFields.ca).toContain('old extra');
      }
      expect((await certsAndProxyConfig()).httpsAgentRequestFields.caCertificatesCount?.extra).toBe(0);
      expect((await certsAndProxyConfig()).httpsAgentRequestFields.ca).toContain('new extra');
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      release?.(Buffer.alloc(0));
      read.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('holds native read slots after abort until the underlying filesystem operations settle', async () => {
    preferences.useCustomCa = true;
    preferences.customCaPath = 'custom.pem';
    const releases: Array<() => void> = [];
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementation(() =>
      new Promise<string>((resolve) => releases.push(() => resolve('cert'))));
    try {
      for (let i = 0; i < 2; i++) {
        const controller = new AbortController();
        const pending = waitForRequestRead(certsAndProxyConfig, controller.signal);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(i + 1));
        controller.abort();
        await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      }
      await expect(certsAndProxyConfig()).rejects.toMatchObject({ code: 'EBUSY' });
      preferences.useCustomCa = false;
      vi.stubEnv('NODE_EXTRA_CA_CERTS', 'extra.pem');
      await expect(certsAndProxyConfig()).rejects.toMatchObject({ code: 'EBUSY' });
      expect(read).toHaveBeenCalledTimes(2);
      releases[0]();
      await Promise.resolve();
      read.mockResolvedValueOnce('extra');
      await expect(certsAndProxyConfig()).resolves.toMatchObject({
        httpsAgentRequestFields: { caCertificatesCount: { extra: 1 } }
      });
    } finally {
      releases.forEach((release) => release());
      read.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('passes client certificate and key bytes through on a successful read', async () => {
    preferences.verifyTls = false;
    preferences.clientCerts = [{ domain: 'example.com', certFilePath: 'client.pem', keyFilePath: 'key.pem' }];
    const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValueOnce(Buffer.from('cert')).mockResolvedValueOnce(Buffer.from('key'));
    try {
      const result = await waitForRequestRead(certsAndProxyConfig, new AbortController().signal);
      expect(result.httpsAgentRequestFields).toMatchObject({ cert: Buffer.from('cert'), key: Buffer.from('key') });
    } finally {
      preferences.clientCerts = [];
      read.mockRestore();
    }
  });

  it('loads CA certificates when verification is on', async () => {
    const { httpsAgentRequestFields } = await certsAndProxyConfig();

    expect(httpsAgentRequestFields.rejectUnauthorized).toBeUndefined();
    expect(httpsAgentRequestFields.ca).toBeTruthy();
  });

  it('fails on a missing custom CA file when verification is on', async () => {
    preferences.useCustomCa = true;
    preferences.customCaPath = '/does/not/exist/ca.pem';

    await expect(certsAndProxyConfig()).rejects.toThrow('Invalid custom CA certificate path');
  });

  it('skips CA certificates when verification is off, so a missing custom CA file does not break requests', async () => {
    preferences.verifyTls = false;
    preferences.useCustomCa = true;
    preferences.customCaPath = '/does/not/exist/ca.pem';

    const { httpsAgentRequestFields } = await certsAndProxyConfig();

    expect(httpsAgentRequestFields.rejectUnauthorized).toBe(false);
    expect(httpsAgentRequestFields.ca).toBeUndefined();
  });
});

describe('getCertsAndProxyConfig proxy settings', () => {
  beforeEach(() => {
    preferences.verifyTls = false;
    preferences.useCustomCa = false;
    preferences.customCaPath = null;
    preferences.collectionProxy = undefined;
    preferences.globalProxy = { disabled: false, inherit: true };
  });

  it.each([false, null, 'shadowed'])('ignores a collection hasOwnProperty field (%s) when proxy is disabled', async (shadow) => {
    preferences.collectionProxy = { disabled: true, hasOwnProperty: shadow };
    const result = await certsAndProxyConfig();
    expect(result.proxyMode).toBe('off');
  });

  it('preserves the shared legacy converter and disabled authentication', async () => {
    preferences.collectionProxy = {
      enabled: true, protocol: 'http', hostname: 'proxy.example.test', port: 8080,
      auth: { enabled: false, username: 'user', password: 'secret' }, hasOwnProperty: false
    };
    const result = await certsAndProxyConfig();
    expect(result.proxyMode).toBe('on');
    expect(result.proxyConfig).toMatchObject({
      protocol: 'http', hostname: 'proxy.example.test', port: 8080, auth: { disabled: true }
    });
  });

  it.each([{ inherit: true }, { enabled: 'global' }, { inherit: true, hasOwnProperty: false }])(
    'inherits global system settings for %j', async (proxy) => {
      preferences.collectionProxy = proxy;
      expect((await certsAndProxyConfig()).proxyMode).toBe('system');
    }
  );

  it('snapshots nested auth and bypass settings before asynchronous preparation', async () => {
    const config = { auth: { username: 'original' }, bypassProxy: ['original.test'] };
    preferences.collectionProxy = { inherit: false, config };
    const pending = certsAndProxyConfig();
    config.auth.username = 'changed';
    config.bypassProxy.push('changed.test');
    await expect(pending).resolves.toMatchObject({
      proxyConfig: { auth: { username: 'original' }, bypassProxy: ['original.test'] }
    });
  });

  it('preserves the modern custom proxy config', async () => {
    const config = { protocol: 'https', hostname: 'proxy.example.test', port: 8443, bypassProxy: 'localhost' };
    preferences.collectionProxy = { inherit: false, config, hasOwnProperty: false };
    const result = await certsAndProxyConfig();
    expect(result.proxyMode).toBe('on');
    expect(result.proxyConfig).toEqual(config);
  });
});
