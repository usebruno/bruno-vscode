import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  createOAuth2UriHandler,
  cancelAuthorization,
  getOAuth2AuthorizationCode,
  getOAuth2ImplicitToken,
  isAuthorizationInProgress,
  getStateWithEditorScheme
} from './authorize-user-in-system-browser';

const env = vscode.env as unknown as { uriScheme: string; openExternal: ReturnType<typeof vi.fn> };

const baseOptions = {
  authorizationUrl: 'https://idp.example.com/authorize',
  callbackUrl: 'https://oauth.usebruno.com/vscode/callback',
  clientId: 'client',
  state: 'abc123'
};

const openedState = (): string | null => {
  const uri = env.openExternal.mock.calls.at(-1)?.[0];
  return new URL(uri.toString()).searchParams.get('state');
};

const callback = (query: string) => createOAuth2UriHandler().handleUri({ query, fragment: '' } as vscode.Uri);

describe('withEditorScheme', () => {
  afterEach(() => {
    env.uriScheme = 'vscode';
  });

  it('leaves state unchanged in VS Code', () => {
    expect(getStateWithEditorScheme('abc123')).toBe('abc123');
  });

  it('prefixes state with the editor scheme in other editors', () => {
    env.uriScheme = 'cursor';
    expect(getStateWithEditorScheme('abc123')).toBe('bruno.cursor.abc123');
    env.uriScheme = 'vscode-insiders';
    expect(getStateWithEditorScheme('abc123')).toBe('bruno.vscode-insiders.abc123');
  });

  it('ignores schemes that are not in the allowlist', () => {
    env.uriScheme = 'java script';
    expect(getStateWithEditorScheme('abc123')).toBe('abc123');
    env.uriScheme = 'vscodium';
    expect(getStateWithEditorScheme('abc123')).toBe('abc123');
  });
});

describe('browser authorization state round-trip', () => {
  beforeEach(() => {
    env.openExternal.mockClear();
  });

  afterEach(() => {
    cancelAuthorization();
    env.uriScheme = 'vscode';
  });

  it.each(['parse', 'open'] as const)('cleans up a synchronous browser failure (%s)', async (mode) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const parse = vi.spyOn(vscode.Uri, 'parse');
    try {
      const failure = () => { throw new Error('invalid URI'); };
      if (mode === 'parse') {
        parse.mockImplementationOnce(failure);
      } else {
        env.openExternal.mockImplementationOnce(failure);
      }
      await expect(getOAuth2AuthorizationCode({ ...baseOptions, signal: controller.signal }))
        .rejects.toThrow('Failed to open authorization URL');
      expect(isAuthorizationInProgress()).toBe(false);
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      parse.mockRestore();
      remove.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not let a stale browser rejection cancel a newer authorization', async () => {
    const controller = new AbortController();
    let rejectOpen!: (error: Error) => void;
    env.openExternal.mockImplementationOnce(() => new Promise<boolean>((_, reject) => { rejectOpen = reject; }));
    const old = getOAuth2AuthorizationCode({ ...baseOptions, signal: controller.signal });
    const canceled = expect(old).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    controller.abort();
    await canceled;
    const current = getOAuth2AuthorizationCode({ ...baseOptions, state: 'new-state' });
    rejectOpen(new Error('late browser failure'));
    await Promise.resolve();
    expect(isAuthorizationInProgress()).toBe(true);
    callback('code=the-code&state=new-state');
    await expect(current).resolves.toMatchObject({ authorizationCode: 'the-code' });
  });

  it('sends unprefixed state and accepts the callback in VS Code', async () => {
    const result = getOAuth2AuthorizationCode(baseOptions);
    expect(openedState()).toBe('abc123');

    callback('code=the-code&state=abc123');
    await expect(result).resolves.toMatchObject({ authorizationCode: 'the-code' });
  });

  it('sends scheme-prefixed state and accepts the callback in Cursor (authorization code)', async () => {
    env.uriScheme = 'cursor';
    const result = getOAuth2AuthorizationCode(baseOptions);
    expect(openedState()).toBe('bruno.cursor.abc123');

    callback('code=the-code&state=bruno.cursor.abc123');
    await expect(result).resolves.toMatchObject({ authorizationCode: 'the-code' });
  });

  it('sends scheme-prefixed state and accepts the callback in Cursor (implicit)', async () => {
    env.uriScheme = 'cursor';
    const result = getOAuth2ImplicitToken(baseOptions);
    expect(openedState()).toBe('bruno.cursor.abc123');

    callback('access_token=tok&token_type=Bearer&state=bruno.cursor.abc123');
    await expect(result).resolves.toMatchObject({ implicitTokens: { access_token: 'tok' } });
  });

  it('rejects a callback carrying the unprefixed state in Cursor', async () => {
    env.uriScheme = 'cursor';
    const result = getOAuth2AuthorizationCode(baseOptions);

    callback('code=the-code&state=abc123');
    await expect(result).rejects.toThrow('state mismatch');
  });

  it('rejects a callback carrying another editor scheme in Cursor', async () => {
    env.uriScheme = 'cursor';
    const result = getOAuth2AuthorizationCode(baseOptions);

    callback('code=the-code&state=bruno.vscode-insiders.abc123');
    await expect(result).rejects.toThrow('state mismatch');
  });

  it('rejects a callback carrying a scheme-prefixed state in VS Code', async () => {
    const result = getOAuth2AuthorizationCode(baseOptions);

    callback('code=the-code&state=bruno.cursor.abc123');
    await expect(result).rejects.toThrow('state mismatch');
  });
});
