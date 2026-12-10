import { describe, expect, it } from 'vitest';
import type { Environment, EnvironmentVariable } from '../../bruno-types';
import { validateEnvironmentName, prepareDraftSave, resolveSelectedEnvironment } from './environment';

function uid(prefix: string) {
  return prefix.padEnd(21, 'a');
}

function createVariable(name: string, value: string, overrides: Partial<EnvironmentVariable> = {}): EnvironmentVariable {
  return {
    uid: uid(name || 'blank'),
    name,
    value,
    type: 'text',
    enabled: true,
    secret: false,
    ...overrides
  };
}

function createEnvironment(name: string, variables: EnvironmentVariable[] = []): Environment {
  return { uid: uid(name), name, variables };
}

function createBlankRow(): EnvironmentVariable {
  return createVariable('', '');
}

describe('resolveSelectedEnvironment', () => {
  const environments = [
    createEnvironment('dev'),
    createEnvironment('staging'),
    createEnvironment('prod')
  ];

  it('keeps the picked environment while it exists', () => {
    expect(resolveSelectedEnvironment(environments, uid('prod'), uid('staging'))?.name).toBe('prod');
  });

  it('falls back to the active environment when the picked one is gone', () => {
    expect(resolveSelectedEnvironment(environments, uid('deleted'), uid('staging'))?.name).toBe('staging');
  });

  it('falls back to the first environment when nothing is picked or active', () => {
    expect(resolveSelectedEnvironment(environments, null, null)?.name).toBe('dev');
  });

  it('resolves to nothing when there are no environments', () => {
    expect(resolveSelectedEnvironment([], uid('prod'), uid('prod'))).toBeUndefined();
  });
});

describe('prepareDraftSave', () => {
  const saved = createEnvironment('dev', [createVariable('host', 'localhost')]);

  it('reports an untouched table as unchanged', () => {
    expect(prepareDraftSave([...saved.variables, createBlankRow()], saved)).toEqual({ status: 'unchanged' });
  });

  it('writes the named rows and leaves the blank one out', () => {
    const token = createVariable('token', 'abc', { secret: true });

    expect(prepareDraftSave([...saved.variables, token, createBlankRow()], saved)).toEqual({
      status: 'ready',
      variables: [...saved.variables, token]
    });
  });

  it('refuses a variable name with characters outside letters, digits, "-", "_" and "."', () => {
    expect(prepareDraftSave(
      [...saved.variables, createVariable('api key', 'abc')],
      saved
    )).toEqual({ status: 'invalid' });
  });

  it('refuses a draft the environment schema rejects, which the store would otherwise drop', () => {
    const malformed = { ...createVariable('token', 'abc'), uid: 'too-short' };

    expect(prepareDraftSave([...saved.variables, malformed], saved)).toEqual({ status: 'invalid' });
  });
});

describe('validateEnvironmentName', () => {
  const environments = [createEnvironment('Dev'), createEnvironment('Prod')];

  it('accepts a name no environment has', () => {
    expect(validateEnvironmentName(undefined, 'Staging', environments)).toBeUndefined();
  });

  it('asks for a name', () => {
    expect(validateEnvironmentName(undefined, '', environments)).toBe('Name is required');
    expect(validateEnvironmentName(undefined, '   ', environments)).toBe('Name is required');
  });

  it('names the character that is not allowed', () => {
    expect(validateEnvironmentName(undefined, 'dev/test', environments)).toBe('Special characters aren\'t allowed in the name. Invalid character \'/\'.');
  });

  it('refuses a name another environment has, whatever its case', () => {
    expect(validateEnvironmentName(undefined, 'dev', environments)).toBe('Environment already exists');
  });

  it('lets a renamed environment keep its own name or change its case', () => {
    expect(validateEnvironmentName(uid('Dev'), 'Dev', environments)).toBeUndefined();
    expect(validateEnvironmentName(uid('Dev'), 'DEV', environments)).toBeUndefined();
    expect(validateEnvironmentName(uid('Dev'), 'Prod', environments)).toBe('Environment already exists');
  });
});
