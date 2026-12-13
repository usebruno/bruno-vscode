import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios, { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { addAwsV4Interceptor, resolveAwsV4Credentials, AwsV4Config } from './awsv4auth-helper';

const mockFromIni = vi.hoisted(() => vi.fn());
// Stub the process boundary. The integration tests exercise the real SDK.
vi.mock('./aws-credential-process', () => ({
  lookupAwsProfile: (options: unknown) => mockFromIni(options)()
}));

const accessKeyId = 'AKIAEXAMPLE';
const profileAccessKeyId = 'PROFILE-KEY';

const echoAdapter: AxiosAdapter = (config: InternalAxiosRequestConfig) =>
  Promise.resolve({ data: '', status: 200, statusText: 'OK', headers: {}, config } as AxiosResponse);

const send = async (awsv4config: AwsV4Config) => {
  const instance = axios.create({ adapter: echoAdapter });
  addAwsV4Interceptor(instance, { awsv4config });
  const response = await instance.request({
    url: 'https://abc123.execute-api.us-east-1.amazonaws.com/prod/items',
    method: 'post',
    headers: { 'content-type': 'application/json' },
    data: JSON.stringify({ hello: 'world' })
  });
  return response.config.headers as Record<string, string | undefined>;
};

describe('addAwsV4Interceptor signs requests with Signature v4', () => {
  it('adds an Authorization header scoped to the given region and service', async () => {
    const headers = await send({ accessKeyId, secretAccessKey: 'secret', region: 'us-east-1', service: 'execute-api' });

    expect(headers.Authorization).toContain(`AWS4-HMAC-SHA256 Credential=${accessKeyId}/`);
    expect(headers.Authorization).toContain('/us-east-1/execute-api/aws4_request');
    expect(headers['X-Amz-Date']).toMatch(/^\d{8}T\d{6}Z$/);
    expect(headers['X-Amz-Security-Token']).toBeUndefined();
  });

  it('includes the session token when temporary credentials are used', async () => {
    const headers = await send({ accessKeyId, secretAccessKey: 'secret', sessionToken: 'session-token', region: 'eu-west-1', service: 's3' });

    expect(headers['X-Amz-Security-Token']).toBe('session-token');
    expect(headers.Authorization).toContain('/eu-west-1/s3/aws4_request');
  });

  it('leaves the request unsigned when the access keys are missing', async () => {
    const headers = await send({ region: 'us-east-1', service: 'execute-api' });

    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Amz-Date']).toBeUndefined();
  });
});

describe('resolveAwsV4Credentials', () => {
  beforeEach(() => mockFromIni.mockReset());

  it('returns the config untouched when no profile is set', async () => {
    const awsv4config = { accessKeyId, secretAccessKey: 'secret', region: 'us-east-1' };

    expect(await resolveAwsV4Credentials({ awsv4config })).toEqual(awsv4config);
    expect(mockFromIni).not.toHaveBeenCalled();
  });

  it('fills the keys from the named profile', async () => {
    mockFromIni.mockReturnValue(async () => ({ accessKeyId: profileAccessKeyId, secretAccessKey: 'profile-secret', sessionToken: 'profile-token' }));

    const resolved = await resolveAwsV4Credentials({ awsv4config: { profileName: 'staging', region: 'us-east-1' } });

    expect(mockFromIni).toHaveBeenCalledWith({ profile: 'staging', ignoreCache: true });
    expect(resolved).toEqual({ profileName: 'staging', region: 'us-east-1', accessKeyId: profileAccessKeyId, secretAccessKey: 'profile-secret', sessionToken: 'profile-token' });
  });

  it('keeps the config when the profile cannot be loaded', async () => {
    mockFromIni.mockReturnValue(async () => {
      throw new Error('Profile staging not found');
    });
    const awsv4config = { profileName: 'staging', region: 'us-east-1' };

    expect(await resolveAwsV4Credentials({ awsv4config })).toEqual(awsv4config);
  });
});

describe('AWS profile lookup ownership', () => {
  beforeEach(() => mockFromIni.mockReset());
  it('shares pending profile lookups and bounds distinct profiles until settlement', async () => {
    const releases: Array<(value: { accessKeyId: string; secretAccessKey: string }) => void> = [];
    const provider = mockFromIni.mockImplementation(() => () => new Promise((resolve) => { releases.push(resolve); }));
    const lookup = (index: number) => resolveAwsV4Credentials({ awsv4config: { profileName: 'profile-' + index } });
    const requests = Array.from({ length: 8 }, (_, index) => lookup(index));
    const duplicate = lookup(0);
    const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret' };
    try {
      await expect(lookup(8)).rejects.toMatchObject({ code: 'EBUSY' });
      expect(provider).toHaveBeenCalledTimes(8);
      expect(releases).toHaveLength(8);
      releases[0](credentials);
      await expect(requests[0]).resolves.toMatchObject(credentials);
      await expect(duplicate).resolves.toMatchObject(credentials);
      const retry = lookup(8);
      await Promise.resolve();
      releases[8](credentials);
      await expect(retry).resolves.toMatchObject(credentials);
      expect(provider).toHaveBeenCalledTimes(9);
    } finally {
      releases.forEach((release) => release(credentials));
      await Promise.allSettled([...requests, duplicate]);
      provider.mockReset();
    }
  });
});
