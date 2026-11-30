import { describe, it, expect, vi } from 'vitest';

// CodeMirror needs a DOM to load; the hint logic under test doesn't use it. autocomplete.ts loads it
// with require(), which vi.mock can't intercept, so the stub is served from Node's module loader.
vi.hoisted(() => {
  void mock('codemirror', { commands: {} });
});

// Node's internal loader behind require(); @types/node doesn't declare it. Only `request` is used here.
declare module 'module' {
  namespace Module {
    let _load: (request: string, ...rest: unknown[]) => unknown;
  }
}

async function mock(mockedUri: string, stub: unknown): Promise<void> {
  const { Module } = await import('module');
  const originalLoad = Module._load;

  Module._load = (request, ...rest) => (request === mockedUri ? stub : originalLoad(request, ...rest));
}

const { getAutoCompleteHints } = await import('./autocomplete');

const ALL_API_GROUPS = ['req', 'res', 'bru'];

/** A single-line editor with the cursor at the end of `line`. */
const editorAt = (line: string) => ({
  getCursor: () => ({ line: 0, ch: line.length }),
  getLine: () => line,
  getRange: (_from: unknown, to: { ch: number }) => line.slice(0, to.ch)
});

const hintsFor = (line: string, showHintsFor: string[] = ALL_API_GROUPS, customHints: string[] = []): string[] =>
  getAutoCompleteHints(editorAt(line), {}, customHints, { showHintsFor })?.list ?? [];

describe('getAutoCompleteHints', () => {
  describe('req hints', () => {
    it('offers the new request methods', () => {
      expect(hintsFor('req.')).toEqual(expect.arrayContaining([
        'getHost()',
        'getPath()',
        'getQueryString()',
        'getPathParams()',
        'deleteHeader(name)',
        'deleteHeaders(data)',
        'headerList'
      ]));
    });

    it('offers the full headerList API, including mutators', () => {
      expect(hintsFor('req.headerList.')).toEqual(expect.arrayContaining([
        'get(name)',
        'has(name, value)',
        'toObject()',
        'add(headerObj)',
        'upsert(headerObj)',
        'remove(predicate)',
        'assimilate(source, prune)'
      ]));
    });
  });

  describe('res hints', () => {
    it('offers a read-only headerList', () => {
      const hints = hintsFor('res.headerList.');

      expect(hints).toEqual(expect.arrayContaining(['get(name)', 'toObject()', 'toJSON()']));
      expect(hints).not.toContain('add(headerObj)');
      expect(hints).not.toContain('upsert(headerObj)');
    });
  });

  describe('bru hints', () => {
    it('offers the collection, env and global env variable helpers', () => {
      expect(hintsFor('bru.getAll')).toEqual([
        'getAllCollectionVars()',
        'getAllEnvVars()',
        'getAllGlobalEnvVars()',
        'getAllVars()'
      ]);
      expect(hintsFor('bru.setCollectionVar')).toEqual(['setCollectionVar(key, value)']);
      expect(hintsFor('bru.deleteGlobalEnvVar')).toEqual(['deleteGlobalEnvVar(key)']);
    });

    it('offers one setEnvVar signature', () => {
      expect(hintsFor('bru.setEnvVar')).toEqual(['setEnvVar(key, value)']);
    });

    it('offers sendRequest, OAuth2 and cookie helpers', () => {
      expect(hintsFor('bru.sendRequest')).toEqual([
        'sendRequest(requestConfig)',
        'sendRequest(requestConfig, callback)'
      ]);
      expect(hintsFor('bru.resetOauth2')).toEqual(['resetOauth2Credential(credentialId)']);
      expect(hintsFor('bru.getOauth2')).toEqual(['getOauth2CredentialVar(key)']);
      expect(hintsFor('bru.cookies.')).toEqual(expect.arrayContaining([
        'get(name)',
        'upsert(cookieObj)',
        'clear()',
        'jar()'
      ]));
    });
  });

  describe('showHintsFor', () => {
    it('only offers the groups that are enabled', () => {
      expect(hintsFor('req.', ['req'])).toContain('getHost()');
      expect(hintsFor('bru.', ['req'])).toEqual([]);
      expect(hintsFor('res.', ['req'])).toEqual([]);
    });

    it('offers no API hints when only non-API groups are enabled', () => {
      expect(hintsFor('req.', ['variables'])).toEqual([]);
    });
  });

  describe('partial roots', () => {
    it('suggests the API root while it is being typed', () => {
      expect(hintsFor('br')).toEqual(['bru']);
      expect(hintsFor('re')).toEqual(['req', 'res']);
    });
  });
});
