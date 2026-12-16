import { describe, expect, it } from 'vitest';
import { sanitizeName, validateName, validateNameError, VARIABLE_NAME_REGEX } from './regex';

describe('validateName', () => {
  it('accepts an ordinary name', () => {
    expect(validateName('Staging - EU')).toBe(true);
    expect(validateNameError('Staging - EU')).toBe('');
  });

  it('rejects an empty name', () => {
    expect(validateName('')).toBe(false);
    expect(validateNameError('')).toBe('Name cannot be empty.');
  });

  it('rejects a name longer than 255 characters', () => {
    expect(validateName('a'.repeat(256))).toBe(false);
    expect(validateNameError('a'.repeat(256))).toBe('Name cannot exceed 255 characters.');
  });

  it('rejects a Windows reserved device name in any case', () => {
    expect(validateName('con')).toBe(false);
    expect(validateNameError('LPT1')).toBe('Name cannot be a reserved device name.');
  });

  it('names the character that is not allowed at the start, in the middle and at the end', () => {
    expect(validateNameError('-dev')).toContain('\'-\'');
    expect(validateNameError('dev/eu')).toContain('\'/\'');
    expect(validateNameError('dev.')).toContain('\'.\'');
    expect(validateName('-dev')).toBe(false);
    expect(validateName('dev/eu')).toBe(false);
    expect(validateName('dev.')).toBe(false);
  });
});

describe('sanitizeName', () => {
  it('replaces characters a file name cannot hold and trims the ends', () => {
    expect(sanitizeName(' - dev/eu: v1. ')).toBe('dev-eu- v1');
  });
});

describe('VARIABLE_NAME_REGEX', () => {
  it('allows letters, digits, "-", "_" and "."', () => {
    expect(VARIABLE_NAME_REGEX.test('api.base_url-2')).toBe(true);
  });

  it('rejects spaces and other punctuation', () => {
    expect(VARIABLE_NAME_REGEX.test('api key')).toBe(false);
    expect(VARIABLE_NAME_REGEX.test('token$')).toBe(false);
  });
});
