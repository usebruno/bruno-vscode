import { describe, expect, it } from 'vitest';
import { parseRequest, parseRequestViaWorker } from './parse';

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
