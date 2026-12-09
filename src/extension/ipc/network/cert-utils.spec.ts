import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCertsAndProxyConfig } from './cert-utils';

const preferences = vi.hoisted(() => ({
  verifyTls: true,
  useCustomCa: false,
  customCaPath: null as string | null,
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
  getBrunoConfig: () => ({ proxy: preferences.collectionProxy })
}));

const certsAndProxyConfig = () => getCertsAndProxyConfig({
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

  it('preserves the modern custom proxy config', async () => {
    const config = { protocol: 'https', hostname: 'proxy.example.test', port: 8443, bypassProxy: 'localhost' };
    preferences.collectionProxy = { inherit: false, config, hasOwnProperty: false };
    const result = await certsAndProxyConfig();
    expect(result.proxyMode).toBe('on');
    expect(result.proxyConfig).toEqual(config);
  });
});
