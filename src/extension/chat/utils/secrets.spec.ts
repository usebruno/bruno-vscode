import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { globalEnvironmentsStore } from '../../store/global-environments';
import { clearDotEnvVars, setDotEnvVars } from '../../store/process-env';
import type { CollectionRoot } from '../../views/NativeSidebarViewProvider';
import { listEnvironments } from './environments';
import { maskSecrets, readSecrets } from './secrets';

/** The secrets the store holds, by collection path, then by environment name; encrypted as `enc:<value>`. */
const stored: Record<string, Record<string, { name: string; value: string }[]>> = {};

vi.mock('../../store/global-environments', () => ({ globalEnvironmentsStore: { getGlobalEnvironments: vi.fn() } }));
vi.mock('../../store/env-secrets', () => ({
  default: class {
    getEnvSecrets(collectionPath: string, { name }: { name: string }) {
      return stored[collectionPath]?.[name] ?? [];
    }
  }
}));
vi.mock('../../utils/encryption', () => ({
  decryptStringSafe: (text: string) => ({ value: text.replace(/^enc:/, '') })
}));
vi.mock('./environments', () => ({ listEnvironments: vi.fn() }));

const payments = {
  uid: 'payments-uid',
  name: 'Payments',
  uri: vscode.Uri.file('/apis/payments')
} as unknown as CollectionRoot;

beforeEach(() => {
  vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([]);
  vi.mocked(listEnvironments).mockResolvedValue([]);
  clearDotEnvVars(payments.uid);
  delete stored['/apis/payments'];
});

describe('readSecrets', () => {
  it('takes the secret variables of every global environment, as text, and none of the others', async () => {
    vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([
      {
        uid: 'g1',
        name: 'Local',
        variables: [
          { name: 'apiKey', value: 'key-local', secret: true },
          { name: 'host', value: 'localhost' }
        ]
      },
      { uid: 'g2', name: 'Shared', variables: [{ name: 'pin', value: 482913, secret: true }] }
    ] as unknown as ReturnType<typeof globalEnvironmentsStore.getGlobalEnvironments>);

    expect(await readSecrets(undefined)).toEqual([
      { name: 'apiKey', value: 'key-local' },
      { name: 'pin', value: '482913' }
    ]);
  });

  it('takes the secrets of every environment of the collection, decrypted', async () => {
    vi.mocked(listEnvironments).mockResolvedValue(['local', 'staging']);
    stored['/apis/payments'] = {
      local: [{ name: 'token', value: 'enc:local-token' }],
      staging: [{ name: 'token', value: 'enc:staging-token' }],
      gone: [{ name: 'token', value: 'enc:of-a-deleted-environment' }]
    };

    expect(await readSecrets(payments)).toEqual([
      { name: 'token', value: 'local-token' },
      { name: 'token', value: 'staging-token' }
    ]);
    expect(listEnvironments).toHaveBeenCalledWith(payments);
  });

  it('takes the longer values of the collection\'s .env file, and nothing from the OS environment', async () => {
    setDotEnvVars(payments.uid, { STRIPE_KEY: 'sk_test_12345', PORT: '3000', DEBUG: 'true' });

    expect(await readSecrets(payments)).toEqual([{ name: 'process.env.STRIPE_KEY', value: 'sk_test_12345' }]);
    expect(await readSecrets(undefined)).toEqual([]);
  });

  it('leaves out a secret too short to tell from ordinary text', async () => {
    vi.mocked(globalEnvironmentsStore.getGlobalEnvironments).mockReturnValue([
      {
        uid: 'g1',
        name: 'Local',
        variables: [
          { name: 'flag', value: 'on', secret: true },
          { name: 'empty', value: '', secret: true },
          { name: 'pin', value: '4829', secret: true }
        ]
      }
    ] as unknown as ReturnType<typeof globalEnvironmentsStore.getGlobalEnvironments>);

    expect(await readSecrets(undefined)).toEqual([{ name: 'pin', value: '4829' }]);
  });
});

describe('maskSecrets', () => {
  const token = { name: 'token', value: 'tok-9f8e7d' };

  it('names the variable in place of its value, in every string however deep, and leaves keys alone', () => {
    const masked = maskSecrets(
      {
        headers: { 'x-echo': 'Bearer tok-9f8e7d', 'set-cookie': ['a=1', 'session=tok-9f8e7d; Path=/'] },
        data: { 'tok-9f8e7d': true, nested: [{ sent: 'tok-9f8e7d' }], count: 2, none: null }
      },
      [token]
    );

    expect(masked).toEqual({
      headers: { 'x-echo': 'Bearer [secret: token]', 'set-cookie': ['a=1', 'session=[secret: token]; Path=/'] },
      data: { 'tok-9f8e7d': true, nested: [{ sent: '[secret: token]' }], count: 2, none: null }
    });
  });

  it('finds a secret written as JSON text or inside a URL, whichever of its characters were encoded', () => {
    const secret = { name: 'password', value: 'p"a/s s&w\\d é' };
    const masked = (text: string) => maskSecrets(text, [secret]);

    expect(masked(`{"sent":${JSON.stringify(secret.value)}}`)).toBe('{"sent":"[secret: password]"}');
    expect(masked('{"sent":"p\\"a\\/s s&w\\\\d \\u00E9"}')).toBe('{"sent":"[secret: password]"}');
    expect(masked(`/login?password=${encodeURIComponent(secret.value)}&next=home`))
      .toBe('/login?password=[secret: password]&next=home');
    expect(masked(`/login?password=${encodeURI(secret.value)}&next=home`))
      .toBe('/login?password=[secret: password]&next=home');
    expect(masked('password=p%22a%2fs+s%26w%5cd+%c3%a9')).toBe('password=[secret: password]');
  });

  it('masks a number that holds a secret', () => {
    const masked = maskSecrets({ pin: 482913, other: 17 }, [{ name: 'pin', value: '482913' }]);

    expect(masked).toEqual({ pin: '[secret: pin]', other: 17 });
  });

  it('masks the longer of two secrets whole, and names the first of two with one value', () => {
    const secrets = [
      { name: 'short', value: 'abcd' },
      { name: 'long', value: 'abcd-efgh' },
      { name: 'alias', value: 'abcd' }
    ];

    expect(maskSecrets('abcd-efgh and abcd', secrets)).toBe('[secret: long] and [secret: short]');
  });

  it('does not mask its own mask again', () => {
    const secrets = [{ name: 'token', value: 'token' }, { name: 'other', value: 'secret' }];

    expect(maskSecrets('token', secrets)).toBe('[secret: token]');
  });

  it('returns the value as it is when there is nothing to mask', () => {
    const response = { data: 'tok-9f8e7d' };

    expect(maskSecrets(response, [])).toBe(response);
  });
});
