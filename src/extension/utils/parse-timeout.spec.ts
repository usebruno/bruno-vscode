import { describe, expect, it, vi } from 'vitest';
import { activateTimeoutProbe, disposeTimeoutProbe, parseRequest, parseRequestViaWorker, parseLargeRequestWithRedaction, preserveTimeoutForSerialization } from './parse';

describe('saved HTTP timeout inheritance', () => {
  it.each([undefined, 0, 500, 'inherit'])('preserves Bru timeout %s', (timeout) => {
    const source = [
      'meta {', '  name: timeout', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout]), '}'
    ].join('\n');
    expect(parseRequest(source, { format: 'bru' }).settings.timeout).toBe(timeout);
  });

  it.each([undefined, 0, 500, 'inherit'])('preserves YAML timeout %s', (timeout) => {
    const source = [
      'info:', '  name: timeout', '  type: http', '  seq: 1',
      'http:', '  method: GET', '  url: http://example.test',
      'settings:', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout])
    ].join('\n');
    expect(parseRequest(source, { format: 'yml' }).settings.timeout).toBe(timeout ?? 'inherit');
  });

  it.each(['"0"', "'0'", '!!str 0'])('preserves explicit YAML zero scalar %s', async (scalar) => {
    const source = [
      'info:', '  name: timeout', '  type: http', '  seq: 1',
      'http:', '  method: GET', '  url: http://example.test',
      'settings:', '  timeout: ' + scalar
    ].join('\n');
    expect(Number(parseRequest(source, { format: 'yml' }).settings.timeout)).toBe(0);
    expect(Number((await parseRequestViaWorker(source, { format: 'yml' })).settings.timeout)).toBe(0);
  });

  it('recovers an escaped YAML timeout key without a literal timeout substring', () => {
    const source = [
      'info:', '  name: escaped', '  type: http', '  seq: 1',
      'http:', '  method: GET', '  url: http://example.test',
      'settings:', '  "time\\u006fut": 0'
    ].join('\n');
    expect(parseRequest(source, { format: 'yml' }).settings.timeout).toBe(0);
  });

  it.each([undefined, 0])('accepts custom-tagged YAML scalars with timeout %s', (timeout) => {
    const source = [
      'info:', '  name: !custom timeout', '  type: http', '  seq: 1',
      'http:', '  method: GET', '  url: http://example.test',
      'settings:', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout])
    ].join('\n');
    expect(parseRequest(source, { format: 'yml' }).settings.timeout).toBe(timeout ?? 'inherit');
  });

  it('does not mistake script text for a real timeout setting', () => {
    const source = [
      'meta {', '  name: timeout', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true', '}',
      'script:pre-request {', '  const text = `settings {', '  timeout: 0', '  }`;', '}'
    ].join('\n');
    expect(parseRequest(source, { format: 'bru' }).settings.timeout).toBeUndefined();
  });

  it.each([undefined, 0])('ignores repeated embedded settings text, timeout=%s', (timeout) => {
    const source = [
      'meta {', '  name: timeout', '  type: http', '  seq: 1', '  timeout: 0', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  "timeout": 0']), '}',
      'script:pre-request {', '  const text = ' + JSON.stringify('settings {'.repeat(200)) + ';', '}'
    ].join('\n');
    expect(parseRequest(source, { format: 'bru' }).settings.timeout).toBe(timeout);
  });

  it('preserves a quoted Bru zero timeout in both parsers and on conversion to YAML', async () => {
    const { stringifyRequest } = require('@usebruno/filestore');
    const source = [
      'meta {', '  name: quoted', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  timeout: "0"', '}'
    ].join('\n');
    const item = parseRequest(source, { format: 'bru' });
    expect(item.settings.timeout).toBe(0);
    expect((await parseRequestViaWorker(source, { format: 'bru' })).settings.timeout).toBe(0);
    const saved = await stringifyRequest(preserveTimeoutForSerialization(item, 'yml'), { format: 'yml' });
    expect(parseRequest(saved, { format: 'yml' }).settings.timeout).toBe(0);
  });

  it('recovers concurrent worker-parsed Bru requests without treating embedded settings as explicit zero', async () => {
    const source = (timeout?: number) => [
      'meta {', '  name: timeout', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout]), '}',
      'script:pre-request {', '  const text = ' + JSON.stringify('settings { timeout: 0 }'.repeat(100)) + ';', '}'
    ].join('\n');
    const [inherited, unlimited] = await Promise.all([
      parseRequestViaWorker(source(), { format: 'bru' }),
      parseRequestViaWorker(source(0), { format: 'bru' })
    ]);
    expect(inherited.settings.timeout).toBeUndefined();
    expect(unlimited.settings.timeout).toBe(0);
  }, 15000);

  it('parses large Bru updates through the worker with explicit format', async () => {
    const source = [
      'meta {', '  name: large', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true', '}'
    ].join('\n');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await parseLargeRequestWithRedaction(source);
      expect(result).toMatchObject({ name: 'large' });
      expect(result).not.toHaveProperty('settings.timeout');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  }, 15000);

  it('does not recreate the recovery worker after disposal', async () => {
    const source = [
      'meta {', '  name: timeout', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true', '}'
    ].join('\n');
    disposeTimeoutProbe();
    try {
      await expect(parseRequestViaWorker(source, { format: 'bru' })).rejects.toThrow('disposed');
    } finally {
      activateTimeoutProbe();
    }
    expect((await parseRequestViaWorker(source, { format: 'bru' })).settings.timeout).toBeUndefined();
  }, 15000);

  it.each([undefined, 0, 500])('preserves Bru timeout when moving to YAML: %s', async (timeout) => {
    const { stringifyRequest } = require('@usebruno/filestore');
    const source = [
      'meta {', '  name: move', '  type: http', '  seq: 1', '}',
      'get {', '  url: http://example.test', '  body: none', '  auth: none', '}',
      'settings {', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout]), '}'
    ].join('\n');
    const item = parseRequest(source, { format: 'bru' });
    const saved = await stringifyRequest(preserveTimeoutForSerialization(item, 'yml'), { format: 'yml' });
    expect(parseRequest(saved, { format: 'yml' }).settings.timeout).toBe(timeout ?? 'inherit');
  });

  it.each([undefined, 0])('preserves YAML timeout through rename and serialization: %s', async (timeout) => {
    const { stringifyRequest } = require('@usebruno/filestore');
    const source = [
      'info:', '  name: before', '  type: http', '  seq: 1',
      'http:', '  method: GET', '  url: http://example.test',
      'settings:', '  encodeUrl: true',
      ...(timeout === undefined ? [] : ['  timeout: ' + timeout])
    ].join('\n');
    const item = parseRequest(source, { format: 'yml' });
    item.name = 'after';
    const saved = await stringifyRequest(item, { format: 'yml' });
    const restored = parseRequest(saved, { format: 'yml' });
    expect(restored.name).toBe('after');
    expect(restored.settings.timeout).toBe(timeout ?? 'inherit');
  });
});
