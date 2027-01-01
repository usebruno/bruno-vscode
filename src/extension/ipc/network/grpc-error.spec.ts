import { describe, test, expect } from 'vitest';
import { serializeGrpcError } from './grpc-error';

// What a webview receives: the message is serialised on its way there.
const post = (value: unknown) => JSON.parse(JSON.stringify(value));

describe('serializeGrpcError', () => {
  test('keeps the message of an Error', () => {
    expect(post(serializeGrpcError(new Error('Invalid URL')))).toEqual({ message: 'Invalid URL' });
  });

  test('keeps the status the server failed with', () => {
    const error = Object.assign(new Error('14 UNAVAILABLE: No connection established'), {
      code: 14,
      details: 'No connection established',
      metadata: { 'retry-after': ['1'] }
    });

    expect(post(serializeGrpcError(error))).toEqual({
      code: 14,
      details: 'No connection established',
      metadata: { 'retry-after': ['1'] },
      message: '14 UNAVAILABLE: No connection established'
    });
  });

  test('wraps an error given as a string', () => {
    expect(serializeGrpcError('Failed to parse message')).toEqual({ message: 'Failed to parse message' });
  });

  test.each([undefined, null, {}])('leaves the message empty when there is nothing to read: %s', (error) => {
    expect(serializeGrpcError(error)).toEqual({ message: '' });
  });
});
