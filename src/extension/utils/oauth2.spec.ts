import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import axios, { AxiosError } from 'axios';
import http from 'http';
import { once } from 'events';
import { preferencesUtil } from '../store/preferences';
import * as proxyUtils from '../ipc/network/proxy-utils';
import * as encryption from './encryption';
import { setExtensionContext } from '../store/oauth2';
import type { ExtensionContext } from 'vscode';
import * as browserAuthorization from '../ipc/network/authorize-user-in-system-browser';
import {
  isTokenExpired,
  applyAdditionalParameters,
  generateCodeVerifier,
  generateCodeChallenge,
  placeOAuth2Token,
  getOAuth2TokenUsingClientCredentials,
  getOAuth2TokenUsingPasswordCredentials,
  getOAuth2TokenUsingAuthorizationCode,
  refreshOauth2Token,
  clearOauth2Credentials,
  persistOauth2Credentials,
  getStoredOauth2Credentials,
  oauth2Store
} from './oauth2';

/**
 * Creates a mock axios adapter that intercepts HTTP requests.
 *
 * Captures the request config for assertions and returns a controlled response.
 */
const createMockAdapter = (responseData: any = { access_token: 'test-token', expires_in: 3600 }) => {
  let capturedConfig: any = null;

  const adapter = async (config: any) => {
    capturedConfig = config;
    return {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      config,
      data: Buffer.from(JSON.stringify(responseData))
    };
  };

  return { adapter, getCapturedConfig: () => capturedConfig };
};

beforeEach(() => {
  let cache: unknown = [];
  setExtensionContext({ globalState: { get: () => cache, update: async (_name: string, value: unknown) => { cache = value; } } } as unknown as ExtensionContext);
});
afterEach(() => setExtensionContext(null));

// ─── Client Credentials Grant ────────────────────────────────────────────────
//
// Tests verify how client credentials (clientId/clientSecret) are transmitted.
// OAuth2 spec (RFC 6749 Section 2.3.1) allows two methods:
//   1. HTTP Basic Authentication header
//   2. Request body parameters

describe('OAuth2 Helper - Client Credentials Grant', () => {
  let originalAdapter: any;

  beforeEach(() => {
    originalAdapter = axios.defaults.adapter;
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
  });

  describe('when credentialsPlacement is basic_auth_header', () => {
    test('should send token request with Authorization header when clientSecret is undefined', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingClientCredentials({
        request: {
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: undefined,
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();
      expect((result.credentials as any)?.access_token).toBe('test-token');

      const capturedConfig = getCapturedConfig();
      expect(capturedConfig).not.toBeNull();

      // Authorization: Basic base64(clientId:) with empty secret
      const expectedAuth = `Basic ${Buffer.from('my-client-id:').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);

      // grant_type must be in body
      expect(capturedConfig.data).toContain('grant_type=client_credentials');

      // client_id should NOT be duplicated in body when using basic_auth_header
      expect(capturedConfig.data).not.toContain('client_id=');
    });

    test('should send token request with Authorization header when clientSecret is empty string', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingClientCredentials({
        request: {
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: '',
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();

      const capturedConfig = getCapturedConfig();
      // Empty string treated same as undefined
      const expectedAuth = `Basic ${Buffer.from('my-client-id:').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);
    });

    test('should send token request with Authorization header when clientSecret is present', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingClientCredentials({
        request: {
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: 'my-secret',
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();

      const capturedConfig = getCapturedConfig();
      const expectedAuth = `Basic ${Buffer.from('my-client-id:my-secret').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);

      // client_secret should NOT be in body when using basic_auth_header
      expect(capturedConfig.data).not.toContain('client_secret=');
    });
  });

  describe('when credentialsPlacement is body', () => {
    test('should send client_id in body and no Authorization header when clientSecret is empty', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingClientCredentials({
        request: {
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: '',
            credentialsPlacement: 'body'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();

      const capturedConfig = getCapturedConfig();
      expect(capturedConfig.headers['Authorization']).toBeUndefined();
      expect(capturedConfig.data).toContain('client_id=my-client-id');
      // Empty client_secret should be omitted
      expect(capturedConfig.data).not.toContain('client_secret=');
    });

    test('should send both client_id and client_secret in body when clientSecret is present', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingClientCredentials({
        request: {
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: 'my-secret',
            credentialsPlacement: 'body'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();

      const capturedConfig = getCapturedConfig();
      expect(capturedConfig.headers['Authorization']).toBeUndefined();
      expect(capturedConfig.data).toContain('client_id=my-client-id');
      expect(capturedConfig.data).toContain('client_secret=my-secret');
    });
  });
});

// ─── Password Grant ──────────────────────────────────────────────────────────
//
// Password grant includes user credentials (username, password) always in body,
// plus client credentials placement is configurable.

describe('OAuth2 Helper - Password Grant', () => {
  let originalAdapter: any;

  beforeEach(() => {
    originalAdapter = axios.defaults.adapter;
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
  });

  describe('when credentialsPlacement is basic_auth_header', () => {
    test('should send token request with Authorization header when clientSecret is undefined', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      const result = await getOAuth2TokenUsingPasswordCredentials({
        request: {
          oauth2: {
            grantType: 'password',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: undefined,
            username: 'testuser',
            password: 'testpass',
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      expect(result.credentials).not.toBeNull();

      const capturedConfig = getCapturedConfig();
      const expectedAuth = `Basic ${Buffer.from('my-client-id:').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);

      expect(capturedConfig.data).toContain('grant_type=password');
      expect(capturedConfig.data).toContain('username=testuser');
      expect(capturedConfig.data).toContain('password=testpass');

      // client_id should NOT be in body when using basic_auth_header
      expect(capturedConfig.data).not.toContain('client_id=');
    });

    test('should send token request with Authorization header when clientSecret is empty string', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      await getOAuth2TokenUsingPasswordCredentials({
        request: {
          oauth2: {
            grantType: 'password',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: '',
            username: 'testuser',
            password: 'testpass',
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      const capturedConfig = getCapturedConfig();
      const expectedAuth = `Basic ${Buffer.from('my-client-id:').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);
    });

    test('should send token request with Authorization header when clientSecret is present', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      await getOAuth2TokenUsingPasswordCredentials({
        request: {
          oauth2: {
            grantType: 'password',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: 'my-secret',
            username: 'testuser',
            password: 'testpass',
            credentialsPlacement: 'basic_auth_header'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      const capturedConfig = getCapturedConfig();
      const expectedAuth = `Basic ${Buffer.from('my-client-id:my-secret').toString('base64')}`;
      expect(capturedConfig.headers['Authorization']).toBe(expectedAuth);
      expect(capturedConfig.data).not.toContain('client_secret=');
    });
  });

  describe('when credentialsPlacement is body', () => {
    test('should send client_id in body and no Authorization header when clientSecret is empty', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      await getOAuth2TokenUsingPasswordCredentials({
        request: {
          oauth2: {
            grantType: 'password',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: '',
            username: 'testuser',
            password: 'testpass',
            credentialsPlacement: 'body'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      const capturedConfig = getCapturedConfig();
      expect(capturedConfig.headers['Authorization']).toBeUndefined();
      expect(capturedConfig.data).toContain('client_id=my-client-id');
      expect(capturedConfig.data).not.toContain('client_secret=');
    });

    test('should send both client_id and client_secret in body when clientSecret is present', async () => {
      const { adapter, getCapturedConfig } = createMockAdapter();
      axios.defaults.adapter = adapter;

      await getOAuth2TokenUsingPasswordCredentials({
        request: {
          oauth2: {
            grantType: 'password',
            accessTokenUrl: 'https://auth.example.com/token',
            clientId: 'my-client-id',
            clientSecret: 'my-secret',
            username: 'testuser',
            password: 'testpass',
            credentialsPlacement: 'body'
          }
        },
        collectionUid: 'test-collection',
        forceFetch: true
      });

      const capturedConfig = getCapturedConfig();
      expect(capturedConfig.headers['Authorization']).toBeUndefined();
      expect(capturedConfig.data).toContain('client_id=my-client-id');
      expect(capturedConfig.data).toContain('client_secret=my-secret');
    });
  });
});

// ─── Token Expiry ────────────────────────────────────────────────────────────

describe('OAuth2 Helper - Token Expiry', () => {
  test('should return true when access_token is missing', () => {
    expect(isTokenExpired(null)).toBe(true);
    expect(isTokenExpired({})).toBe(true);
    expect(isTokenExpired({ refresh_token: 'abc' })).toBe(true);
  });

  test('should return false when no expiration info', () => {
    expect(isTokenExpired({ access_token: 'token' })).toBe(false);
    expect(isTokenExpired({ access_token: 'token', expires_in: 3600 })).toBe(false);
    expect(isTokenExpired({ access_token: 'token', created_at: Date.now() })).toBe(false);
  });

  test('should return true when token is expired', () => {
    const credentials = {
      access_token: 'token',
      expires_in: 3600,
      created_at: Date.now() - 4000 * 1000 // created 4000 seconds ago, expires after 3600
    };
    expect(isTokenExpired(credentials)).toBe(true);
  });

  test('should return false when token is still valid', () => {
    const credentials = {
      access_token: 'token',
      expires_in: 3600,
      created_at: Date.now() - 1000 * 1000 // created 1000 seconds ago, expires after 3600
    };
    expect(isTokenExpired(credentials)).toBe(false);
  });
});

// ─── Additional Parameters ───────────────────────────────────────────────────

describe('OAuth2 Helper - Additional Parameters', () => {
  test('should apply header parameters', () => {
    const requestConfig = { url: 'https://auth.example.com/token', headers: {} as Record<string, string> };
    const data: Record<string, string> = {};

    applyAdditionalParameters(requestConfig, data, [
      { name: 'X-Custom-Header', value: 'custom-value', sendIn: 'headers', enabled: true }
    ]);

    expect(requestConfig.headers['X-Custom-Header']).toBe('custom-value');
  });

  test('should apply query parameters', () => {
    const requestConfig = { url: 'https://auth.example.com/token', headers: {} as Record<string, string> };
    const data: Record<string, string> = {};

    applyAdditionalParameters(requestConfig, data, [
      { name: 'audience', value: 'https://api.example.com', sendIn: 'queryparams', enabled: true }
    ]);

    expect(requestConfig.url).toContain('audience=');
    expect(requestConfig.url).toContain('https%3A%2F%2Fapi.example.com');
  });

  test('should apply body parameters', () => {
    const requestConfig = { url: 'https://auth.example.com/token', headers: {} as Record<string, string> };
    const data: Record<string, string> = {};

    applyAdditionalParameters(requestConfig, data, [
      { name: 'resource', value: 'https://api.example.com', sendIn: 'body', enabled: true }
    ]);

    expect(data['resource']).toBe('https://api.example.com');
  });

  test('should skip disabled parameters', () => {
    const requestConfig = { url: 'https://auth.example.com/token', headers: {} as Record<string, string> };
    const data: Record<string, string> = {};

    applyAdditionalParameters(requestConfig, data, [
      { name: 'X-Skip', value: 'skip-me', sendIn: 'headers', enabled: false }
    ]);

    expect(requestConfig.headers['X-Skip']).toBeUndefined();
  });

  test('should skip parameters without a name', () => {
    const requestConfig = { url: 'https://auth.example.com/token', headers: {} as Record<string, string> };
    const data: Record<string, string> = {};

    applyAdditionalParameters(requestConfig, data, [
      { name: '', value: 'no-name', sendIn: 'headers', enabled: true }
    ]);

    expect(Object.keys(requestConfig.headers)).toHaveLength(0);
  });
});

// ─── Token Placement ─────────────────────────────────────────────────────────

describe('OAuth2 Helper - Token Placement', () => {
  test('should place token in Authorization header with Bearer prefix by default', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { access_token: 'my-token' }, { grantType: 'client_credentials' });

    expect(request.headers['Authorization']).toBe('Bearer my-token');
  });

  test('should place token in Authorization header with custom prefix', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { access_token: 'my-token' }, {
      grantType: 'client_credentials',
      tokenPlacement: 'header',
      tokenHeaderPrefix: 'Token'
    });

    expect(request.headers['Authorization']).toBe('Token my-token');
  });

  test('should place token in query params', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { access_token: 'my-token' }, {
      grantType: 'client_credentials',
      tokenPlacement: 'queryparams',
      tokenQueryKey: 'token'
    });

    expect(request.url).toContain('token=my-token');
    expect(request.headers['Authorization']).toBeUndefined();
  });

  test('should use default query key access_token', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { access_token: 'my-token' }, {
      grantType: 'client_credentials',
      tokenPlacement: 'queryparams'
    });

    expect(request.url).toContain('access_token=my-token');
  });

  test('should use id_token when tokenSource is id_token', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { access_token: 'access', id_token: 'id-tok' }, {
      grantType: 'client_credentials',
      tokenSource: 'id_token' as any
    });

    expect(request.headers['Authorization']).toBe('Bearer id-tok');
  });

  test('should not modify request when token value is missing', () => {
    const request: { headers: Record<string, string>; url: string } = { headers: {}, url: 'https://api.example.com/data' };
    placeOAuth2Token(request, { refresh_token: 'refresh-only' }, { grantType: 'client_credentials' });

    expect(request.headers['Authorization']).toBeUndefined();
    expect(request.url).toBe('https://api.example.com/data');
  });
});

// ─── PKCE ────────────────────────────────────────────────────────────────────

describe('OAuth2 Helper - PKCE', () => {
  test('should generate a code verifier of expected length', () => {
    const verifier = generateCodeVerifier();
    // 22 random bytes → 44 hex characters
    expect(verifier).toHaveLength(44);
    expect(verifier).toMatch(/^[0-9a-f]+$/);
  });

  test('should generate different verifiers each time', () => {
    const v1 = generateCodeVerifier();
    const v2 = generateCodeVerifier();
    expect(v1).not.toBe(v2);
  });

  test('should generate a valid base64url-encoded code challenge', () => {
    const verifier = 'test-verifier-string';
    const challenge = generateCodeChallenge(verifier);

    // Should be base64url encoded (no +, /, or = characters)
    expect(challenge).not.toContain('+');
    expect(challenge).not.toContain('/');
    expect(challenge).not.toContain('=');
    expect(challenge.length).toBeGreaterThan(0);
  });

  test('should produce consistent challenge for same verifier', () => {
    const verifier = 'consistent-verifier';
    const c1 = generateCodeChallenge(verifier);
    const c2 = generateCodeChallenge(verifier);
    expect(c1).toBe(c2);
  });
});

// ─── Validation ──────────────────────────────────────────────────────────────

describe('OAuth2 Helper - Validation', () => {
  test('client_credentials should return error when accessTokenUrl is missing', async () => {
    const result = await getOAuth2TokenUsingClientCredentials({
      request: {
        oauth2: { grantType: 'client_credentials', clientId: 'id' }
      },
      collectionUid: 'test',
      forceFetch: true
    });

    expect(result.error).toContain('Access Token URL is required');
    expect(result.credentials).toBeNull();
  });

  test('client_credentials should return error when clientId is missing', async () => {
    const result = await getOAuth2TokenUsingClientCredentials({
      request: {
        oauth2: { grantType: 'client_credentials', accessTokenUrl: 'https://auth.example.com/token' }
      },
      collectionUid: 'test',
      forceFetch: true
    });

    expect(result.error).toContain('Client ID is required');
    expect(result.credentials).toBeNull();
  });

  test('password should return error when username is missing', async () => {
    const result = await getOAuth2TokenUsingPasswordCredentials({
      request: {
        oauth2: {
          grantType: 'password',
          accessTokenUrl: 'https://auth.example.com/token',
          clientId: 'id',
          password: 'pass'
        }
      },
      collectionUid: 'test',
      forceFetch: true
    });

    expect(result.error).toContain('Username is required');
  });

  test('password should return error when password is missing', async () => {
    const result = await getOAuth2TokenUsingPasswordCredentials({
      request: {
        oauth2: {
          grantType: 'password',
          accessTokenUrl: 'https://auth.example.com/token',
          clientId: 'id',
          username: 'user'
        }
      },
      collectionUid: 'test',
      forceFetch: true
    });

    expect(result.error).toContain('Password is required');
  });
});

// ─── TLS and proxy settings ──────────────────────────────────────────────────

describe('OAuth2 Helper - TLS and proxy settings', () => {
  let originalAdapter: any;

  beforeEach(() => {
    originalAdapter = axios.defaults.adapter;
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
  });

  const certsAndProxyConfig = (rejectUnauthorized?: boolean): any => ({
    proxyMode: 'off',
    proxyConfig: {},
    httpsAgentRequestFields: { keepAlive: true, rejectUnauthorized, ca: 'custom-ca' },
    interpolationOptions: {}
  });

  test('resolves the settings for the token URL and applies them to the token request', async () => {
    const { adapter, getCapturedConfig } = createMockAdapter();
    axios.defaults.adapter = adapter;
    const resolveCertsAndProxyConfig = vi.fn(async () => certsAndProxyConfig(false));

    await getOAuth2TokenUsingClientCredentials({
      request: {
        oauth2: { grantType: 'client_credentials', accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' }
      },
      collectionUid: 'test',
      forceFetch: true,
      resolveCertsAndProxyConfig
    });

    expect(resolveCertsAndProxyConfig).toHaveBeenCalledWith('https://auth.example.com/token', expect.any(AbortSignal));
    expect(getCapturedConfig().httpsAgent.options).toMatchObject({ rejectUnauthorized: false, ca: 'custom-ca' });
  });

  test('verifies certificates when no settings are resolved', async () => {
    const { adapter, getCapturedConfig } = createMockAdapter();
    axios.defaults.adapter = adapter;

    await getOAuth2TokenUsingClientCredentials({
      request: {
        oauth2: { grantType: 'client_credentials', accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' }
      },
      collectionUid: 'test',
      forceFetch: true
    });

    expect(getCapturedConfig().httpsAgent.options.rejectUnauthorized).toBe(true);
  });
});

describe('OAuth2 token upload lifecycle', () => {
  test.each([0, 3_000_000_000])('uses a Node-safe finite token timeout for preference %d', async (preference) => {
    const originalAdapter = axios.defaults.adapter;
    const configuredTimeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(preference);
    const { adapter, getCapturedConfig } = createMockAdapter();
    axios.defaults.adapter = adapter;
    try {
      const result = await getOAuth2TokenUsingClientCredentials({
        request: { oauth2: { grantType: 'client_credentials',
          accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' } },
        collectionUid: 'timeout-default', forceFetch: true
      });
      expect(result.credentials?.access_token).toBe('test-token');
      const limit = preference === 0 ? 30_000 : 2_147_483_647;
      expect(getCapturedConfig().timeout).toBeLessThanOrEqual(limit);
      expect(getCapturedConfig().timeout).toBeGreaterThan(limit - 1000);
    } finally {
      axios.defaults.adapter = originalAdapter;
      configuredTimeout.mockRestore();
    }
  });

  test('bounds the complete response even when the token server keeps sending bytes', async () => {
    const configuredTimeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(1000);
    let interval: ReturnType<typeof setInterval> | undefined;
    let sent = 0;
    let clientDisconnected = false;
    const local = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"access_token":"');
        interval = setInterval(() => {
          sent++;
          res.write('a');
        }, 50);
        res.once('close', () => {
          clearInterval(interval);
        });
      });
    });
    local.on('connection', (socket) => {
      socket.once('close', () => { clientDisconnected = true; });
    });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const result = await getOAuth2TokenUsingClientCredentials({
        request: { oauth2: { grantType: 'client_credentials',
          accessTokenUrl: 'http://127.0.0.1:' + (local.address() as { port: number }).port + '/token',
          clientId: 'id' } },
        collectionUid: 'trickled-token', forceFetch: true
      });
      expect(sent).toBeGreaterThan(0);
      expect(result.credentials).toBeNull();
      expect(result.debugInfo?.data[0]).toMatchObject({ response: { statusText: AxiosError.ECONNABORTED } });
      await vi.waitFor(() => expect(clientDisconnected).toBe(true), { timeout: 2000 });
    } finally {
      clearInterval(interval);
      configuredTimeout.mockRestore();
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  }, 5000);

  test('bounds certificate and proxy discovery before token dispatch', async () => {
    let aborted = false;
    const configuredTimeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(100);
    const originalAdapter = axios.defaults.adapter;
    const adapter = vi.fn(createMockAdapter().adapter);
    axios.defaults.adapter = adapter;
    try {
      const result = await getOAuth2TokenUsingClientCredentials({
        request: { oauth2: { grantType: 'client_credentials',
          accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' } },
        collectionUid: 'stalled-token-discovery', forceFetch: true,
        resolveCertsAndProxyConfig: (_url, signal) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason);
          }, { once: true });
        })
      });
      expect(aborted).toBe(true);
      expect(result.credentials).toBeNull();
      expect(result.debugInfo?.data[0]).toMatchObject({ response: { statusText: AxiosError.ECONNABORTED } });
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      axios.defaults.adapter = originalAdapter;
      configuredTimeout.mockRestore();
    }
  });

  test.each([200, 400])('keeps the correct refresh result after an early %i response and upload timeout', async (status) => {
    const configuredTimeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(1500);
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue({
      access_token: 'old-access', refresh_token: 'a'.repeat(16 * 1024 * 1024)
    });
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue(undefined);
    const sockets = new Set<import('net').Socket>();
    let responded = false;
    let incoming: http.IncomingMessage | undefined;
    const local = http.createServer((req, res) => {
      incoming = req;
      req.once('data', () => {
        req.pause();
        responded = true;
        const body = JSON.stringify(status === 200 ? { access_token: 'must-not-persist' } : { error: 'invalid_grant' });
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'keep-alive' });
        res.end(body);
      });
    });
    local.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    try {
      local.listen(0, '127.0.0.1');
      await once(local, 'listening');
      const result = await refreshOauth2Token({
        requestCopy: { oauth2: {
          accessTokenUrl: 'http://127.0.0.1:' + (local.address() as { port: number }).port + '/token',
          clientId: 'id' } },
        collectionUid: 'early-token-' + status
      });
      expect(responded).toBe(true);
      expect(result.credentials).toBeNull();
      expect(update).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledTimes(status === 400 ? 1 : 0);
      expect(result.debugInfo?.data[0]).toMatchObject(status === 400
        ? { response: { status: 400, data: { error: 'invalid_grant' } } }
        : { response: { statusText: AxiosError.ECONNABORTED } });
      // Allow the peer to consume buffered TCP data and observe the client's
      // close; do not destroy server-side sockets before checking client cleanup.
      incoming?.resume();
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 3000 });
    } finally {
      configuredTimeout.mockRestore();
      read.mockRestore();
      clear.mockRestore();
      update.mockRestore();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  }, 10000);
});

describe('OAuth2 validation failures', () => {
  test.each([
    ['client credentials', getOAuth2TokenUsingClientCredentials, { accessTokenUrl: 'https://token.test' }, 'Client ID'],
    ['password credentials', getOAuth2TokenUsingPasswordCredentials, { accessTokenUrl: 'https://token.test', clientId: 'client' }, 'Username']
  ] as const)('preserves existing credentials on %s validation failure', async (_label, fetchToken, oauth2, missing) => {
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection');
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection');
    try {
      const result = await fetchToken({ request: { oauth2 }, collectionUid: 'validation-test', forceFetch: true });
      expect(result).toMatchObject({ credentials: null, credentialsRetained: true, error: expect.stringContaining(missing) });
      expect(result.debugInfo).toBeUndefined();
      expect(clear).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      clear.mockRestore();
      update.mockRestore();
    }
  });
});

describe('OAuth2 browser fallback diagnostics', () => {
  test.each([
    ['Authorization was cancelled by user', 'Authorization was cancelled by user', false],
    ['Failed to open authorization URL in system browser', 'Failed to open authorization URL in system browser', false],
    ['OAuth2 authorization timed out after 5 minutes', 'OAuth2 authorization timed out after 5 minutes', false],
    ['OAuth2 state mismatch: the returned state does not match the issued state.', 'OAuth2 state mismatch: the returned state does not match the issued state.', false],
    ['OAuth2 authorization error: sensitive-provider-description', 'OAuth2 browser authorization failed', false],
    ['Authorization was cancelled by user', 'Authorization was cancelled by user', true]
  ] as const)('preserves refresh diagnostics for %s (newer credential=%s)', async (message, expected, newer) => {
    const key = { collectionUid: 'browser-fallback', url: 'https://token.test', credentialsId: 'default' };
    let stored: Record<string, unknown> | null = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockImplementation(() => {
      stored = null;
      return Promise.resolve({ collectionUid: 'test' });
    });
    const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
      stored = credentials ?? null;
      return { collectionUid: 'test' };
    });
    const browser = vi.spyOn(browserAuthorization, 'getOAuth2AuthorizationCode').mockImplementation(async () => {
      if (newer) {
        await persistOauth2Credentials({ ...key, credentials: { access_token: 'newer' } });
      }
      throw new Error(message);
    });
    try {
      axios.defaults.adapter = async (config) => {
        throw new AxiosError('invalid grant', AxiosError.ERR_BAD_REQUEST, config, undefined, {
          status: 400, statusText: 'Bad Request', headers: {}, config,
          data: Buffer.from(JSON.stringify({ error: 'invalid_grant' }))
        });
      };
      const result = getOAuth2TokenUsingAuthorizationCode({
        collectionUid: key.collectionUid,
        request: { oauth2: { grantType: 'authorization_code', authorizationUrl: 'https://token.test/authorize',
          accessTokenUrl: key.url, clientId: 'id', autoRefreshToken: true, autoFetchToken: true } }
      });
      await expect(result).rejects.toMatchObject({ message: expected, update: {
        ...key, error: expected, credentials: null, credentialsRetained: newer,
        debugInfo: { data: [
          { response: { status: 400, statusText: 'Bad Request' } },
          { request: { url: 'Browser authorization' }, response: { status: '-', statusText: expected } }
        ] }
      } });
      if (newer) {
        expect(stored).toMatchObject({ access_token: 'newer' });
      } else {
        expect(stored).toBeNull();
      }
    } finally {
      browser.mockRestore();
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
      write.mockRestore();
    }
  });
});

describe('OAuth2 refresh credential lifecycle', () => {
  test.each(['invalid_client', 'echoed-secret'])('restricts exchange and refresh notifications to known codes (%s)', async (code) => {
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue({ refresh_token: 'refresh' });
    const collectionUid = 'token-error';
    const request = { oauth2: { accessTokenUrl: 'https://token.test', clientId: 'client' } };
    try {
      axios.defaults.adapter = createMockAdapter({ error: code, error_description: 'secret in description' }).adapter;
      const grant = await getOAuth2TokenUsingClientCredentials({ request, collectionUid, forceFetch: true });
      const refresh = await refreshOauth2Token({ requestCopy: request, collectionUid });
      expect(grant.error).toBe(code === 'invalid_client' ? code : 'OAuth2 token exchange failed');
      expect(refresh.error).toBe(code === 'invalid_client' ? code : 'OAuth2 token refresh failed');
      expect(refresh.credentialsRetained).toBe(true);
    } finally {
      read.mockRestore();
      axios.defaults.adapter = originalAdapter;
    }
  });

  test.each(['timeout', 'temporarily_unavailable', 'invalid_grant', 'success'] as const)(
    'handles refresh outcome %s without discarding credentials on transient failure', async (outcome) => {
      const previous = { access_token: 'old-access', refresh_token: 'old-refresh' };
      const replacement = { access_token: 'new-access', refresh_token: 'new-refresh' };
      const originalAdapter = axios.defaults.adapter;
      const timeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(1000);
      const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
      const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
      const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue({ collectionUid: 'refresh-lifecycle' });
      try {
        axios.defaults.adapter = async (config) => {
          if (outcome === 'timeout') {
            throw new AxiosError('token timeout', AxiosError.ECONNABORTED, config);
          }
          const response = {
            status: outcome === 'success' ? 200 : 400,
            statusText: outcome === 'success' ? 'OK' : 'Bad Request',
            headers: { 'content-type': 'application/json' },
            config,
            data: Buffer.from(JSON.stringify(outcome === 'success' ? replacement : { error: outcome }))
          };
          if (outcome !== 'success') {
            throw new AxiosError('token request failed', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
          }

          return response;
        };
        const result = await refreshOauth2Token({
          requestCopy: { oauth2: { accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' } },
          collectionUid: 'refresh-lifecycle'
        });
        if (outcome === 'success') {
          expect(result.credentials).toEqual(replacement);
          expect(update).toHaveBeenCalledWith(expect.objectContaining({
            credentials: expect.objectContaining(replacement)
          }));
        } else {
          expect(result.credentials).toBeNull();
          expect(update).not.toHaveBeenCalled();
        }
        expect(clear).toHaveBeenCalledTimes(outcome === 'invalid_grant' ? 1 : 0);
        if (outcome !== 'success') {
          expect(result.credentialsRetained).toBe(outcome !== 'invalid_grant');
        }
        if (outcome === 'timeout') {
          expect(result.debugInfo?.data[0]).toMatchObject({ response: { statusText: AxiosError.ECONNABORTED } });
        }
      } finally {
        axios.defaults.adapter = originalAdapter;
        timeout.mockRestore();
        read.mockRestore();
        clear.mockRestore();
        update.mockRestore();
      }
    }
  );

  test.each(['refresh', 'fallback'])('a newer credential survives invalid_grant during %s', async (phase) => {
    const previous = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const newer = { access_token: 'new', refresh_token: 'replacement', created_at: 2 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
    try {
      axios.defaults.adapter = async (config) => {
        const refresh = String(config.data).includes('grant_type=refresh_token');
        if (refresh === (phase === 'refresh')) {
          read.mockReturnValue(newer);
        }
        const response = {
          status: 400, statusText: 'Bad Request', headers: {}, config,
          data: Buffer.from(JSON.stringify({ error: refresh ? 'invalid_grant' : 'invalid_request' }))
        };
        throw new AxiosError('token exchange failed', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
      };
      const result = await getOAuth2TokenUsingClientCredentials({
        collectionUid: 'overlap',
        request: { oauth2: { accessTokenUrl: 'https://auth.example.com/token', clientId: 'id', autoRefreshToken: true, autoFetchToken: true } }
      });
      expect(clear).toHaveBeenCalledTimes(phase === 'refresh' ? 0 : 1);
      if (phase === 'refresh') {
        expect(result).toMatchObject({ credentials: null, credentialsRetained: true });
        expect(result.debugInfo?.data).toMatchObject([{ response: { status: 400, data: { error: 'invalid_grant' } } }]);

        return;
      }
      expect(result).toMatchObject({ credentials: null, credentialsRetained: true, error: 'invalid_request' });
      expect(result.debugInfo?.data).toMatchObject([
        { response: { data: { error: 'invalid_grant' } } },
        { response: { data: { error: 'invalid_request' } } }
      ]);
    } finally {
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
    }
  });

  test.each([null, { access_token: 'newer', refresh_token: 'other', created_at: 2 }])(
    'discards a late successful refresh after the stored grant changes to %j', async (current) => {
      const previous = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
      const originalAdapter = axios.defaults.adapter;
      const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
      const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue(undefined);
      const { adapter } = createMockAdapter({ access_token: 'late' });
      const exchange = vi.fn(async (config) => {
        read.mockReturnValue(current);

        return adapter(config);
      });
      try {
        axios.defaults.adapter = exchange;
        const result = await getOAuth2TokenUsingClientCredentials({
          collectionUid: 'overlap',
          request: { oauth2: { accessTokenUrl: 'https://token.test', refreshTokenUrl: 'https://refresh.test',
            clientId: 'id', autoRefreshToken: true, autoFetchToken: true } }
        });
        expect(result).toMatchObject({ url: 'https://token.test', credentials: null, credentialsRetained: true });
        expect(result.debugInfo?.data).toMatchObject([{ request: { url: 'https://refresh.test' }, response: { status: 200 } }]);
        expect(exchange).toHaveBeenCalledOnce();
        expect(update).not.toHaveBeenCalled();
      } finally {
        axios.defaults.adapter = originalAdapter;
        read.mockRestore();
        update.mockRestore();
      }
    });

  test.each(['write', 'clear then write'] as const)('keeps fresh client grants separate on a shared key after %s', async (mutation) => {
    const key = { collectionUid: 'shared', url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let stored: Record<string, unknown> | null = null;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
    const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
      stored = credentials ?? null;
      return { collectionUid: 'test' };
    });
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    try {
      axios.defaults.adapter = async (config) => {
        const clientId = new URLSearchParams(config.data).get('client_id');
        if (clientId === 'A') {
          started();
          await gate;
        }
        return createMockAdapter({ access_token: clientId }).adapter(config);
      };
      const send = (clientId: string) => getOAuth2TokenUsingClientCredentials({
        collectionUid: key.collectionUid,
        request: { oauth2: { accessTokenUrl: key.url, credentialsPlacement: 'body', autoFetchToken: true, clientId } }
      });
      const first = send('A');
      await running;
      if (mutation === 'clear then write') {
        clearOauth2Credentials(key);
      }
      const second = await send('B');
      release();
      const late = await first;
      expect(second.credentials?.access_token).toBe('B');
      expect(late.credentials?.access_token).toBe(mutation === 'write' ? 'A' : undefined);
      expect(late.credentialsRetained).toBe(true);
      expect(stored).toMatchObject({ access_token: 'B' });
      expect(write).toHaveBeenCalledOnce();
    } finally {
      release();
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      write.mockRestore();
      clear.mockRestore();
    }
  });

  test.each(['identical', 'different placement', 'different client', 'different scope', 'different TLS'])('shares parallel refresh results only for equivalent inputs (%s)', async (inputs) => {
    let stored: Record<string, unknown> = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
    let finishSecond!: () => void;
    const saved = new Promise<void>((resolve) => { finishSecond = resolve; });
    const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
      stored = credentials!;
      finishSecond();
      return { collectionUid: 'test' };
    });
    let calls = 0;
    try {
      axios.defaults.adapter = async (config) => {
        const first = ++calls === 1;
        if (!first) {
          await saved;
        }
        return createMockAdapter({ access_token: first ? 'winner' : 'late' }).adapter(config);
      };
      const send = (second: boolean) => getOAuth2TokenUsingClientCredentials({
        collectionUid: 'parallel',
        request: { oauth2: {
          accessTokenUrl: 'https://token.test', autoRefreshToken: true, autoFetchToken: true,
          clientId: second && inputs === 'different client' ? 'other' : 'id',
          scope: second && inputs === 'different scope' ? 'write' : 'read',
          tokenHeaderPrefix: second && inputs === 'different placement' ? 'Custom' : 'Bearer'
        } },
        resolveCertsAndProxyConfig: async () => ({ proxyMode: 'off', proxyConfig: {},
          interpolationOptions: {} as never, httpsAgentRequestFields: { keepAlive: true,
            cert: Buffer.from(second && inputs === 'different TLS' ? 'cert-B' : 'cert-A') } })
      });
      const results = await Promise.all([send(false), send(true)]);
      expect(calls).toBe(2);
      expect(write).toHaveBeenCalledOnce();
      expect(results[0].credentials?.access_token).toBe('winner');
      expect(results[1].credentials?.access_token).toBe(['identical', 'different placement'].includes(inputs) ? 'winner' : undefined);
      for (const result of results) {
        expect(result.debugInfo?.data).toMatchObject([{ response: { status: 200 } }]);
      }
    } finally {
      finishSecond();
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      write.mockRestore();
    }
  });

  test.each(['same TLS', 'different TLS', 'same system route', 'opaque system route', 'system failure', 'different system route', 'settings failure', 'manual clear', 'invalid_grant first', 'invalid_grant different TLS',
    'invalid_grant opaque system', 'invalid_grant opaque system manual clear', 'invalid_grant opaque system different TLS',
    'invalid_grant different system route'] as const)(
    'checks refresh equivalence after delayed TLS resolution (%s)', async (mode) => {
      const key = { collectionUid: 'delayed-settings', url: 'https://token.test', credentialsId: 'default' };
      let stored: Record<string, unknown> | null = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
      const originalAdapter = axios.defaults.adapter;
      const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
      const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockImplementation(() => {
        stored = null;
        return Promise.resolve({ collectionUid: 'test' });
      });
      const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
        stored = credentials ?? null;
        return { collectionUid: 'test' };
      });
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const rejectFirst = mode.startsWith('invalid_grant');
      const system = mode.includes('system');
      const direct = { no_proxy: 'token.test' };
      const discovery = vi.spyOn(proxyUtils, 'getSystemProxyConfig').mockResolvedValue(direct);
      if (mode.includes('opaque system')) {
        discovery.mockResolvedValue({});
      } else if (mode === 'system failure') {
        discovery.mockResolvedValueOnce(direct).mockRejectedValueOnce(new Error('System proxy unavailable'));
      } else if (mode.includes('different system route')) {
        discovery.mockResolvedValueOnce(direct).mockResolvedValueOnce({ https_proxy: 'http://proxy.test:8080' });
      }
      let calls = 0;
      try {
        axios.defaults.adapter = async (config) => {
          const first = ++calls === 1;
          if (first && rejectFirst) {
            throw new AxiosError('invalid grant', AxiosError.ERR_BAD_REQUEST, config, undefined, {
              status: 400, statusText: 'Bad Request', headers: {}, config,
              data: Buffer.from(JSON.stringify({ error: 'invalid_grant' }))
            });
          }
          return createMockAdapter({ access_token: first ? 'winner' : 'late', refresh_token: 'rotated' }).adapter(config);
        };
        const send = (slow: boolean) => refreshOauth2Token({
          collectionUid: key.collectionUid,
          requestCopy: { oauth2: { accessTokenUrl: key.url, clientId: 'id' } },
          resolveCertsAndProxyConfig: async () => {
            if (slow) {
              started();
              await gate;
              if (mode === 'settings failure') {
                throw new Error('settings unavailable');
              }
            }

            return { proxyMode: system ? 'system' : 'off', proxyConfig: {}, interpolationOptions: {} as never,
              httpsAgentRequestFields: { keepAlive: true,
                cert: Buffer.from(slow && mode.includes('different TLS') ? 'cert-B' : 'cert-A') } };
          }
        });
        const delayed = send(true);
        await ready;
        const first = await send(false);
        expect(first.credentials?.access_token).toBe(rejectFirst ? undefined : 'winner');
        if (mode.includes('manual clear')) {
          await clearOauth2Credentials(key);
        }
        release();
        const result = await delayed;
        const savedRotation = ['invalid_grant first', 'invalid_grant opaque system', 'invalid_grant different system route'].includes(mode);
        const expected = mode === 'same TLS' || mode === 'same system route' ? 'winner' : savedRotation ? 'late' : undefined;
        expect(result.credentials?.access_token).toBe(expected);
        if (mode.includes('manual clear') || (rejectFirst && !savedRotation)) {
          expect(stored).toBeNull();
        } else {
          expect(stored).toMatchObject({ access_token: rejectFirst ? 'late' : 'winner' });
        }
        if (mode === 'system failure') {
          expect(result.error).toBe('OAuth2 token refresh failed');
          expect(calls).toBe(1);
        }
        expect(write).toHaveBeenCalledTimes(rejectFirst && !savedRotation ? 0 : 1);
      } finally {
        discovery.mockRestore();
        release();
        axios.defaults.adapter = originalAdapter;
        read.mockRestore();
        clear.mockRestore();
        write.mockRestore();
      }
    });

  test.each(['manual', 'refresh', 'automatic'] as const)('reports credential encryption failure without replacing the cache (%s)', async (mode) => {
    const key = { collectionUid: 'failed-save', url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const adapter = vi.fn(createMockAdapter({ access_token: 'new', refresh_token: 'rotated' }).adapter);
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: {
        access_token: 'old', refresh_token: 'old-refresh', expires_in: -1
      } })).toBe(true);
      update.mockClear();
      encrypt.mockReturnValue({ success: false, value: '', error: 'encryption failed' });
      axios.defaults.adapter = adapter;
      const request = { oauth2: { accessTokenUrl: key.url, clientId: 'id', autoRefreshToken: true, autoFetchToken: true } };
      const result = mode === 'refresh'
        ? await refreshOauth2Token({ collectionUid: key.collectionUid, requestCopy: request })
        : await getOAuth2TokenUsingClientCredentials({ collectionUid: key.collectionUid, request, forceFetch: mode === 'manual' });
      expect(result).toMatchObject({ ...key, credentials: null, credentialsRetained: true, error: 'Unable to save OAuth2 credentials' });
      expect(adapter).toHaveBeenCalledOnce();
      expect(update).not.toHaveBeenCalled();
      expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ access_token: 'old', refresh_token: 'old-refresh' });
    } finally {
      axios.defaults.adapter = originalAdapter;
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each(['reject', 'clear'] as const)('does not publish an unacknowledged rotated token (%s)', async (mode) => {
    const key = { collectionUid: 'pending-save-' + mode, url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let complete!: () => void;
    let fail!: (error: Error) => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const adapter = vi.fn(createMockAdapter({ access_token: 'new', refresh_token: 'rotated' }).adapter);
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old', refresh_token: 'old-refresh', expires_in: -1 } })).toBe(true);
      update.mockImplementationOnce(async (_name, value) => { cache = value; started(); await gate; });
      axios.defaults.adapter = adapter;
      const request = { oauth2: { accessTokenUrl: key.url, clientId: 'id', autoRefreshToken: true, autoFetchToken: true } };
      const result = getOAuth2TokenUsingClientCredentials({ collectionUid: key.collectionUid, request });
      await ready;
      expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ access_token: 'old' });
      if (mode === 'clear') {
        const clearing = clearOauth2Credentials(key);
        complete();
        expect(await clearing).toBe(true);
        expect(await result).toMatchObject({ credentials: null, credentialsRetained: true });
        expect(oauth2Store.getCredentialsForCollection(key)).toBeNull();
      } else {
        const peer = getOAuth2TokenUsingClientCredentials({ collectionUid: key.collectionUid, request });
        fail(new Error('storage unavailable'));
        expect(await result).toMatchObject({ credentials: null, credentialsRetained: true, error: 'Unable to save OAuth2 credentials' });
        expect(await peer).toMatchObject({ credentials: null, credentialsRetained: true, error: 'Unable to save OAuth2 credentials' });
      }
      expect(adapter).toHaveBeenCalledOnce();
    } finally {
      complete();
      await clearOauth2Credentials(key);
      axios.defaults.adapter = originalAdapter;
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each([false, true])('keeps an unacknowledged token hidden after failed clear (all URLs=%s)', async (allUrls) => {
    const key = { collectionUid: 'failed-clear-' + allUrls, url: 'https://token.test', credentialsId: 'default' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const clear = { ...key, url: allUrls ? undefined : key.url };
    try {
      update.mockImplementationOnce(async (_name, value) => { cache = value; throw new Error('save rejected'); });
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'staged' } })).toBe(false);
      expect(oauth2Store.getCredentialsForCollection(key)).toBeNull();
      expect(getStoredOauth2Credentials(key)).toBeNull();

      // Reject before changing the readable Memento snapshot.
      update.mockRejectedValueOnce(new Error('clear rejected'));
      expect(await clearOauth2Credentials(clear)).toBe(false);
      expect(oauth2Store.getCredentialsForCollection(key)).toBeNull();
      expect(getStoredOauth2Credentials(key)).toBeNull();

      expect(await clearOauth2Credentials(clear)).toBe(true);
      expect(getStoredOauth2Credentials(key)).toBeNull();
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'recovered' } })).toBe(true);
      expect(getStoredOauth2Credentials(key)).toMatchObject({ access_token: 'recovered' });
    } finally {
      await clearOauth2Credentials(key);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each(['reject-identical-external', 'resolve-overwritten'] as const)('does not misreport a concurrent clear (%s)', async (mode) => {
    const key = { collectionUid: 'external-clear-' + mode, url: 'https://token.test', credentialsId: 'default' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = JSON.parse(JSON.stringify(value)); });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old' } })).toBe(true);
      const previous = cache;
      update.mockClear();
      let settle!: () => void;
      let reject!: (error: Error) => void;
      const gate = new Promise<void>((resolve, fail) => { settle = resolve; reject = fail; });
      update.mockImplementationOnce(async (_name, value) => { cache = JSON.parse(JSON.stringify(value)); await gate; });
      const clearing = clearOauth2Credentials(key);
      await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
      if (mode === 'reject-identical-external') {
        cache = JSON.parse(JSON.stringify(cache));
        reject(new Error('local clear rejected'));
      } else {
        cache = JSON.parse(JSON.stringify(previous));
        settle();
      }
      expect(await clearing).toBe(false);
      expect(update).toHaveBeenCalledOnce();
      expect(getStoredOauth2Credentials(key)).toEqual(mode === 'reject-identical-external' ? null : expect.objectContaining({ access_token: 'old' }));
    } finally {
      await clearOauth2Credentials(key);
      setExtensionContext(null);
    }
  });

  test('a queued conditional clear does not delete an externally replaced credential', async () => {
    const key = { collectionUid: 'conditional-clear', url: 'https://token.test', credentialsId: 'default' };
    const other = { ...key, collectionUid: 'queued-write' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old' } })).toBe(true);
      const expected = getStoredOauth2Credentials(key);
      update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
      const saving = persistOauth2Credentials({ ...other, credentials: { access_token: 'other' } });
      const clearing = oauth2Store.clearCredentialsForCollection({ ...key, expected });
      const external = JSON.parse(JSON.stringify(cache));
      external.find((entry: { collectionUid: string }) => entry.collectionUid === key.collectionUid).credentials[0].data = JSON.stringify({ access_token: 'new' });
      cache = external;
      release();
      expect(await saving).toBe(true);
      expect(await clearing).toBeUndefined();
      expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ access_token: 'new' });
    } finally {
      release();
      await clearOauth2Credentials(key);
      await clearOauth2Credentials(other);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each(['removed-before-write', 'replacement-during-write'] as const)('does not authorize renewal after an external change (%s)', async (mode) => {
    const key = { collectionUid: 'automatic-clear-' + mode, url: 'https://token.test', credentialsId: 'default' };
    const other = { ...key, collectionUid: 'other-' + mode };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old' } })).toBe(true);
      const expected = getStoredOauth2Credentials(key);
      const original = JSON.parse(JSON.stringify(cache));
      update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
      if (mode === 'removed-before-write') {
        const saving = persistOauth2Credentials({ ...other, credentials: { access_token: 'other' } });
        const clearing = oauth2Store.clearCredentialsForCollection({ ...key, expected });
        cache = [];
        release();
        expect(await saving).toBe(false);
        expect(await clearing).toBeUndefined();
        expect(oauth2Store.getCredentialsForCollection(key)).toBeNull();
      } else {
        const clearing = oauth2Store.clearCredentialsForCollection({ ...key, expected });
        await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
        original[0].credentials[0].data = JSON.stringify({ access_token: 'new' });
        cache = original;
        release();
        expect(await clearing).toBeUndefined();
        expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ access_token: 'new' });
      }
    } finally {
      release();
      await clearOauth2Credentials(key);
      await clearOauth2Credentials(other);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each(['save-then-clear', 'two-clears'] as const)('failed explicit clear does not quarantine a saved grant (%s)', async (mode) => {
    const key = { collectionUid: 'clear-guard-' + mode, url: 'https://token.test', credentialsId: 'default' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      if (mode === 'save-then-clear') {
        update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
        const saving = persistOauth2Credentials({ ...key, credentials: { access_token: 'saved' } });
        const clearing = clearOauth2Credentials(key);
        update.mockRejectedValueOnce(new Error('clear failed'));
        release();
        expect(await saving).toBe(true);
        expect(await clearing).toBe(false);
      } else {
        expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'saved' } })).toBe(true);
        update.mockImplementationOnce(async () => { await gate; throw new Error('first clear failed'); });
        const first = clearOauth2Credentials(key);
        const second = clearOauth2Credentials(key);
        update.mockRejectedValueOnce(new Error('second clear failed'));
        release();
        expect(await first).toBe(false);
        expect(await second).toBe(false);
      }
      expect(getStoredOauth2Credentials(key)).toMatchObject({ access_token: 'saved' });
    } finally {
      release();
      await clearOauth2Credentials(key);
      setExtensionContext(null);
    }
  });

  test('a queued conditional refresh save cannot overwrite a delivered replacement', async () => {
    const key = { collectionUid: 'queued-refresh-cas', url: 'https://token.test', credentialsId: 'default' };
    const other = { ...key, collectionUid: 'queued-refresh-blocker' };
    let cache: any = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old', refresh_token: 'old-refresh' } })).toBe(true);
      const baseline = getStoredOauth2Credentials(key)!;
      update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
      const blocker = persistOauth2Credentials({ ...other, credentials: { access_token: 'other' } });
      const saving = persistOauth2Credentials({ ...key, credentials: { access_token: 'rotated', refresh_token: 'new-refresh' } },
        undefined, undefined, undefined, baseline);
      cache = JSON.parse(JSON.stringify(cache));
      cache.find((item: any) => item.collectionUid === key.collectionUid).credentials[0].data =
        JSON.stringify({ access_token: 'replacement', refresh_token: 'replacement-refresh' });
      release();
      expect(await blocker).toBe(true);
      expect(await saving).toBe(false);
      expect(getStoredOauth2Credentials(key)).toMatchObject({ access_token: 'replacement' });
    } finally {
      release();
      await clearOauth2Credentials(key);
      await clearOauth2Credentials(other);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each([true, false])('reports superseded manual fetches without changing automatic exchange behavior (manual=%s)', async (manual) => {
    const key = { collectionUid: 'manual-exchange-race', url: 'https://token.test', credentialsId: 'default' };
    const previous = axios.defaults.adapter;
    let start!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { start = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    axios.defaults.adapter = async (config) => {
      start();
      await gate;
      return createMockAdapter({ access_token: 'late' }).adapter(config);
    };
    try {
      const result = getOAuth2TokenUsingClientCredentials({
        collectionUid: key.collectionUid,
        request: { oauth2: { accessTokenUrl: key.url, clientId: 'id', autoFetchToken: true } },
        forceFetch: manual
      });
      await ready;
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'winner' } })).toBe(true);
      release();
      if (manual) {
        await expect(result).resolves.toMatchObject({ credentials: null, credentialsRetained: true, error: 'OAuth2 credentials changed during token exchange' });
      } else {
        await expect(result).resolves.toMatchObject({ credentials: { access_token: 'late' }, credentialsRetained: true });
      }
      expect(getStoredOauth2Credentials(key)).toMatchObject({ access_token: 'winner' });
    } finally {
      release();
      axios.defaults.adapter = previous;
      await clearOauth2Credentials(key);
    }
  });

  test('a superseded save leaves the external replacement readable', async () => {
    const key = { collectionUid: 'external-save', url: 'https://token.test', credentialsId: 'default' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
      const saving = persistOauth2Credentials({ ...key, credentials: { access_token: 'local' } });
      const external = JSON.parse(JSON.stringify(cache));
      external[0].credentials[0].data = JSON.stringify({ access_token: 'external' });
      cache = external;
      release();
      expect(await saving).toBe(false);
      expect(getStoredOauth2Credentials(key)).toMatchObject({ access_token: 'external' });
    } finally {
      release();
      await clearOauth2Credentials(key);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test('reads a delivered external change before the next credential mutation', async () => {
    const key = { collectionUid: 'external-snapshot', url: 'https://token.test', credentialsId: 'default' };
    const other = { ...key, collectionUid: 'other-external' };
    let cache: unknown = [];
    setExtensionContext({ globalState: { get: () => cache, update: async (_name: string, value: unknown) => { cache = value; } } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'removed' } })).toBe(true);
      cache = [];
      expect(getStoredOauth2Credentials(key)).toBeNull();
      expect(await persistOauth2Credentials({ ...other, credentials: { access_token: 'retained' } })).toBe(true);
      expect(JSON.stringify(cache)).not.toContain('removed');
    } finally {
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test('refreshes the acknowledged baseline after waiting for a concurrent save', async () => {
    const key = { collectionUid: 'waiting-refresh', url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let cache: unknown = [];
    let complete!: () => void;
    const gate = new Promise<void>((resolve) => { complete = resolve; });
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    try {
      update.mockImplementationOnce(async (_name, value) => { cache = value; await gate; });
      const save = persistOauth2Credentials({ ...key, credentials: { access_token: 'initial', refresh_token: 'initial-refresh' } });
      const refresh = refreshOauth2Token({ collectionUid: key.collectionUid, requestCopy: { oauth2: { accessTokenUrl: key.url, clientId: 'id' } } });
      axios.defaults.adapter = createMockAdapter({ access_token: 'rotated', refresh_token: 'rotated-refresh' }).adapter;
      complete();
      expect(await save).toBe(true);
      expect(await refresh).toMatchObject({ credentials: { access_token: 'rotated' } });
      expect(getStoredOauth2Credentials(key)).toMatchObject({ refresh_token: 'rotated-refresh' });
    } finally {
      complete();
      axios.defaults.adapter = originalAdapter;
      await clearOauth2Credentials(key);
      setExtensionContext(null);
    }
  });

  test('a failed save cannot leak into a later whole-cache write', async () => {
    const key = { collectionUid: 'failed-snapshot', url: 'https://token.test', credentialsId: 'default' };
    const other = { ...key, collectionUid: 'other-snapshot' };
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    try {
      update.mockImplementationOnce(async (_name, value) => { cache = value; throw new Error('save rejected'); });
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'rejected' } })).toBe(false);
      expect(await persistOauth2Credentials({ ...other, credentials: { access_token: 'saved' } })).toBe(true);
      expect(JSON.stringify(cache)).not.toContain('rejected');
      expect(oauth2Store.getCredentialsForCollection(other)).toMatchObject({ access_token: 'saved' });
    } finally {
      await clearOauth2Credentials(key);
      await clearOauth2Credentials(other);
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test.each([true, false])('keeps a rotated refresh only when explicit clear fails (clear succeeds=%s)', async (succeeds) => {
    const key = { collectionUid: 'refresh-clear-outcome-' + succeeds, url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    try {
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'old', refresh_token: 'old-refresh' } })).toBe(true);
      axios.defaults.adapter = async (config) => {
        started();
        await gate;
        return createMockAdapter({ access_token: 'rotated', refresh_token: 'new-refresh' }).adapter(config);
      };
      const refresh = refreshOauth2Token({
        collectionUid: key.collectionUid, requestCopy: { oauth2: { accessTokenUrl: key.url, clientId: 'id' } }
      });
      await ready;
      if (!succeeds) {
        update.mockImplementationOnce(async (_name, value) => { cache = value; throw new Error('clear rejected'); });
      }
      const clearing = clearOauth2Credentials(key);
      release();
      expect(await clearing).toBe(succeeds);
      const result = await refresh;
      if (succeeds) {
        expect(result).toMatchObject({ credentials: null, superseded: true });
        expect(getStoredOauth2Credentials(key)).toBeNull();
      } else {
        expect(result.credentials).toMatchObject({ access_token: 'rotated', refresh_token: 'new-refresh' });
        expect(getStoredOauth2Credentials(key)).toMatchObject({ refresh_token: 'new-refresh' });
      }
    } finally {
      release();
      await clearOauth2Credentials(key);
      axios.defaults.adapter = originalAdapter;
      setExtensionContext(null);
    }
  });

  test('preserves a rotated refresh when a concurrent manual write fails encryption', async () => {
    const key = { collectionUid: 'encryption-failure', url: 'https://token.test', credentialsId: 'default' };
    const originalAdapter = axios.defaults.adapter;
    let cache: unknown = [];
    const update = vi.fn(async (_name: string, value: unknown) => { cache = value; });
    setExtensionContext({ globalState: { get: () => cache, update } } as unknown as ExtensionContext);
    const encrypt = vi.spyOn(encryption, 'encryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    const decrypt = vi.spyOn(encryption, 'decryptStringSafe').mockImplementation((value) => ({ success: true, value }));
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    try {
      await persistOauth2Credentials({ ...key, credentials: { access_token: 'old', refresh_token: 'old-refresh' } });
      axios.defaults.adapter = async (config) => {
        started();
        await gate;
        return createMockAdapter({ access_token: 'rotated', refresh_token: 'new-refresh' }).adapter(config);
      };
      const refresh = refreshOauth2Token({
        collectionUid: key.collectionUid, requestCopy: { oauth2: { accessTokenUrl: key.url, clientId: 'id' } }
      });
      await ready;
      update.mockClear();
      encrypt.mockReturnValueOnce({ success: false, value: '', error: 'encryption failed' });
      expect(await persistOauth2Credentials({ ...key, credentials: { access_token: 'manual' } })).toBe(false);
      expect(update).not.toHaveBeenCalled();
      expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ access_token: 'old' });
      release();
      expect((await refresh).credentials).toMatchObject({ access_token: 'rotated' });
      expect(oauth2Store.getCredentialsForCollection(key)).toMatchObject({ refresh_token: 'new-refresh' });
    } finally {
      release();
      axios.defaults.adapter = originalAdapter;
      encrypt.mockRestore();
      decrypt.mockRestore();
      setExtensionContext(null);
    }
  });

  test('keeps a rotated refresh token when an equivalent peer fails first with different token placement', async () => {
    let stored: Record<string, unknown> | null = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockImplementation(() => {
      stored = null;
      return Promise.resolve({ collectionUid: 'test' });
    });
    const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
      stored = credentials ?? null;
      return { collectionUid: 'test' };
    });
    let calls = 0;
    try {
      axios.defaults.adapter = async (config) => {
        if (++calls === 1) {
          started();
          await gate;
          return createMockAdapter({ access_token: 'rotated', refresh_token: 'new-refresh' }).adapter(config);
        }
        throw new AxiosError('invalid grant', AxiosError.ERR_BAD_REQUEST, config, undefined, {
          status: 400, statusText: 'Bad Request', headers: {}, config,
          data: Buffer.from(JSON.stringify({ error: 'invalid_grant' }))
        });
      };
      const send = (prefix: string) => refreshOauth2Token({
        collectionUid: 'rotation-order',
        requestCopy: { oauth2: { accessTokenUrl: 'https://token.test', clientId: 'id', tokenHeaderPrefix: prefix } }
      });
      const success = send('Bearer');
      await ready;
      const failure = await send('Custom');
      expect(failure.credentials).toBeNull();
      expect(stored).toBeNull();
      release();
      expect((await success).credentials?.access_token).toBe('rotated');
      expect(stored).toMatchObject({ refresh_token: 'new-refresh' });
      expect(write).toHaveBeenCalledOnce();
    } finally {
      release();
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
      write.mockRestore();
    }
  });

  test.each(['clear', 'clear-all-urls', 'replace', 'unrelated'] as const)(
    'respects %s during fallback even after invalid_grant removed the original key', async (mutation) => {
      const key = { collectionUid: 'fallback', url: 'https://token.test', credentialsId: 'account' };
      let stored: Record<string, unknown> | null = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
      const originalAdapter = axios.defaults.adapter;
      const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(() => stored);
      const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockImplementation(() => {
        stored = null;
        return Promise.resolve({ collectionUid: 'test' });
      });
      const write = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockImplementation(({ credentials }) => {
        stored = credentials ?? null;
        return { collectionUid: 'test' };
      });
      try {
        axios.defaults.adapter = async (config) => {
          if (String(config.data).includes('grant_type=refresh_token')) {
            const response = { status: 400, statusText: 'Bad Request', headers: {}, config,
              data: Buffer.from(JSON.stringify({ error: 'invalid_grant' })) };
            throw new AxiosError('expired', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
          }
          expect(stored).toBeNull();
          if (mutation === 'replace') {
            await persistOauth2Credentials({ ...key, credentials: { access_token: 'newer' } });
          } else {
            clearOauth2Credentials({ ...key, url: mutation === 'clear-all-urls' ? undefined :
              mutation === 'unrelated' ? 'https://other.test' : key.url });
          }
          return createMockAdapter({ access_token: 'fallback' }).adapter(config);
        };
        const result = await getOAuth2TokenUsingClientCredentials({
          collectionUid: key.collectionUid,
          request: { oauth2: { accessTokenUrl: key.url, credentialsId: key.credentialsId, clientId: 'id',
            autoRefreshToken: true, autoFetchToken: true } }
        });
        expect(result.debugInfo?.data).toMatchObject([{ response: { status: 400 } }, { response: { status: 200 } }]);
        const expected = mutation === 'replace' ? 'newer' : mutation === 'unrelated' ? 'fallback' : undefined;
        expect(result.credentials?.access_token).toBe(mutation === 'unrelated' ? 'fallback' : undefined);
        expect(stored?.access_token).toBe(expected);
        expect(write).toHaveBeenCalledTimes(expected ? 1 : 0);
      } finally {
        axios.defaults.adapter = originalAdapter;
        read.mockRestore();
        clear.mockRestore();
        write.mockRestore();
      }
    });

  test('uses the original grant for refresh storage and publication when the exchange URL differs', async () => {
    const accessTokenUrl = 'https://auth.example.com/token';
    const refreshTokenUrl = 'https://auth.example.com/refresh';
    const previous = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(({ url }) => url === accessTokenUrl ? previous : null);
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue({ collectionUid: 'refresh-url-test' });
    const { adapter, getCapturedConfig } = createMockAdapter({ access_token: 'updated' });
    try {
      axios.defaults.adapter = adapter;
      const result = await getOAuth2TokenUsingClientCredentials({
        collectionUid: 'refresh-url-test',
        request: { oauth2: { accessTokenUrl, refreshTokenUrl, clientId: 'id', autoRefreshToken: true } }
      });
      expect(getCapturedConfig().url).toBe(refreshTokenUrl);
      expect(result).toMatchObject({ url: accessTokenUrl, credentials: { access_token: 'updated', refresh_token: 'refresh' } });
      expect(update).toHaveBeenCalledOnce();
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        url: result.url, credentialsId: result.credentialsId, credentials: expect.objectContaining(result.credentials!)
      }));
    } finally {
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      update.mockRestore();
    }
  });

  test.each([false, true])('invalidates the original grant on invalid_grant (separate refresh endpoint=%s)', async (separate) => {
    const accessTokenUrl = 'https://auth.example.com/token';
    const refreshTokenUrl = separate ? 'https://auth.example.com/refresh' : accessTokenUrl;
    const previous = { access_token: 'expired', refresh_token: 'refresh', expires_in: 1, created_at: 1 };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue(undefined);
    const adapter = vi.fn(async (config) => {
      const refresh = String(config.data).includes('grant_type=refresh_token');
      const response = {
        status: 400, statusText: 'Bad Request', headers: {}, config,
        data: Buffer.from(JSON.stringify({ error: refresh ? 'invalid_grant' : 'invalid_request' }))
      };
      throw new AxiosError('token exchange failed', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
    });
    try {
      axios.defaults.adapter = adapter;
      const result = await getOAuth2TokenUsingClientCredentials({
        collectionUid: 'refresh-url-test',
        request: { oauth2: { accessTokenUrl, refreshTokenUrl, clientId: 'id', autoRefreshToken: true, autoFetchToken: true } }
      });
      expect(adapter).toHaveBeenCalledTimes(2);
      expect(adapter.mock.calls[0][0].url).toBe(refreshTokenUrl);
      expect(adapter.mock.calls[1][0].url).toBe(accessTokenUrl);
      expect(clear).toHaveBeenCalledWith(expect.objectContaining({ url: accessTokenUrl }));
      expect(result).toMatchObject({ url: accessTokenUrl, credentials: null, credentialsRetained: false, error: 'invalid_request' });
      expect(update).not.toHaveBeenCalled();
    } finally {
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
      update.mockRestore();
    }
  });

  test.each([[true, true], [true, false], [false, false]])('keeps refresh failure distinct from fresh grant (auto-fetch=%s, fresh-success=%s)', async (autoFetchToken, freshSuccess) => {
    const previous = { access_token: 'expired', refresh_token: 'retained', expires_in: 1, created_at: 1 };
    const replacement = { access_token: 'new-access', refresh_token: 'new-refresh' };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockResolvedValue({ collectionUid: 'test' });
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue({ collectionUid: 'automatic-refresh-fallback' });
    const adapter = vi.fn(async (config) => {
      const refresh = String(config.data).includes('grant_type=refresh_token');
      const failed = refresh || !freshSuccess;
      const response = {
        status: failed ? 400 : 200,
        statusText: failed ? 'Bad Request' : 'OK',
        headers: { 'content-type': 'application/json' },
        config,
        data: Buffer.from(JSON.stringify(failed ? { error: refresh ? 'temporarily_unavailable' : 'invalid_request' } : replacement))
      };
      if (failed) {
        throw new AxiosError('token exchange failed', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
      }

      return response;
    });
    try {
      axios.defaults.adapter = adapter;
      const result = await getOAuth2TokenUsingClientCredentials({
        collectionUid: 'automatic-refresh-fallback',
        request: { oauth2: { grantType: 'client_credentials', accessTokenUrl: 'https://auth.example.com/token',
          clientId: 'id', autoRefreshToken: true, autoFetchToken } }
      });
      expect(adapter).toHaveBeenCalledTimes(autoFetchToken ? 2 : 1);
      expect(result.debugInfo?.data).toHaveLength(autoFetchToken ? 2 : 1);
      expect(result.debugInfo?.data[0]).toMatchObject({ response: { status: 400 } });
      if (autoFetchToken) {
        expect(result.debugInfo?.data[1]).toMatchObject({ response: { status: freshSuccess ? 200 : 400 } });
      }
      expect(result.credentials).toEqual(autoFetchToken && freshSuccess ? replacement : null);
      expect(clear).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(autoFetchToken && freshSuccess ? 1 : 0);
      if (!autoFetchToken || !freshSuccess) {
        expect(result.credentialsRetained).toBe(true);
        expect(result.error).toBe(autoFetchToken ? 'invalid_request' : 'temporarily_unavailable');
      }
    } finally {
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
      update.mockRestore();
    }
  });
});
