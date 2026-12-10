import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import axios, { AxiosError } from 'axios';
import http from 'http';
import { once } from 'events';
import { preferencesUtil } from '../store/preferences';
import {
  isTokenExpired,
  applyAdditionalParameters,
  generateCodeVerifier,
  generateCodeChallenge,
  placeOAuth2Token,
  getOAuth2TokenUsingClientCredentials,
  getOAuth2TokenUsingPasswordCredentials,
  refreshOauth2Token,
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

    expect(resolveCertsAndProxyConfig).toHaveBeenCalledWith('https://auth.example.com/token');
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
    const configuredTimeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(100);
    const originalAdapter = axios.defaults.adapter;
    const adapter = vi.fn(createMockAdapter().adapter);
    axios.defaults.adapter = adapter;
    try {
      const result = await getOAuth2TokenUsingClientCredentials({
        request: { oauth2: { grantType: 'client_credentials',
          accessTokenUrl: 'https://auth.example.com/token', clientId: 'id' } },
        collectionUid: 'stalled-token-discovery', forceFetch: true,
        resolveCertsAndProxyConfig: () => new Promise(() => {})
      });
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
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockReturnValue(undefined);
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

describe('OAuth2 refresh credential lifecycle', () => {
  test.each(['timeout', 'temporarily_unavailable', 'invalid_grant', 'success'] as const)(
    'handles refresh outcome %s without discarding credentials on transient failure', async (outcome) => {
      const previous = { access_token: 'old-access', refresh_token: 'old-refresh' };
      const replacement = { access_token: 'new-access', refresh_token: 'new-refresh' };
      const originalAdapter = axios.defaults.adapter;
      const timeout = vi.spyOn(preferencesUtil, 'getRequestTimeout').mockReturnValue(1000);
      const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
      const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockReturnValue(undefined);
      const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue(undefined);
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

  test.each([true, false])('keeps refresh failure distinct from fresh grant (auto-fetch=%s)', async (autoFetchToken) => {
    const previous = { access_token: 'expired', refresh_token: 'retained', expires_in: 1, created_at: 1 };
    const replacement = { access_token: 'new-access', refresh_token: 'new-refresh' };
    const originalAdapter = axios.defaults.adapter;
    const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(previous);
    const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockReturnValue(undefined);
    const update = vi.spyOn(oauth2Store, 'updateCredentialsForCollection').mockReturnValue(undefined);
    const adapter = vi.fn(async (config) => {
      const refresh = String(config.data).includes('grant_type=refresh_token');
      const response = {
        status: refresh ? 400 : 200,
        statusText: refresh ? 'Bad Request' : 'OK',
        headers: { 'content-type': 'application/json' },
        config,
        data: Buffer.from(JSON.stringify(refresh ? { error: 'invalid_request' } : replacement))
      };
      if (refresh) {
        throw new AxiosError('refresh failed', AxiosError.ERR_BAD_REQUEST, config, undefined, response);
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
      expect(result.credentials).toEqual(autoFetchToken ? replacement : null);
      expect(clear).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(autoFetchToken ? 1 : 0);
    } finally {
      axios.defaults.adapter = originalAdapter;
      read.mockRestore();
      clear.mockRestore();
      update.mockRestore();
    }
  });
});
