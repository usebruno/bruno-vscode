import { describe, expect, it } from 'vitest';
import type { Environment, EnvironmentVariable } from '../../bruno-types';
import { isDraftModified, prepareDraftSave, resolveSelectedEnvironment } from './environment-draft';

const uid = (prefix: string) => prefix.padEnd(21, 'a');

const createVariable = (name: string, value: string, overrides: Partial<EnvironmentVariable> = {}): EnvironmentVariable => ({
  uid: uid(name || 'blank'),
  name,
  value,
  type: 'text',
  enabled: true,
  secret: false,
  ...overrides
});

const createEnvironment = (name: string, variables: EnvironmentVariable[] = []): Environment => ({ uid: uid(name), name, variables });

const createBlankRow = (): EnvironmentVariable => createVariable('', '');

describe('resolveSelectedEnvironment', () => {
  const environments = [createEnvironment('dev'), createEnvironment('staging'), createEnvironment('prod')];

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

describe('isDraftModified', () => {
  const saved = createEnvironment('dev', [createVariable('host', 'localhost'), createVariable('port', '3000')]);

  it('treats the saved variables followed by the blank row as unmodified', () => {
    expect(isDraftModified([...saved.variables, createBlankRow()], saved)).toBe(false);
  });

  it('ignores a row whose name is only whitespace', () => {
    expect(isDraftModified([...saved.variables, createVariable('  ', 'half typed')], saved)).toBe(false);
  });

  it('does not mind the order of a row\'s keys', () => {
    const { uid: hostUid, ...rest } = saved.variables[0];

    expect(isDraftModified([{ ...rest, uid: hostUid }, saved.variables[1]], saved)).toBe(false);
  });

  it('treats a row that crossed the webview boundary with an unset field as unmodified', () => {
    const edited = { ...saved.variables[0], dataType: undefined };
    const received = JSON.parse(JSON.stringify(edited));

    expect(isDraftModified([received, saved.variables[1]], saved)).toBe(false);
  });

  it('sees an edited value', () => {
    expect(isDraftModified([createVariable('host', 'example.com'), saved.variables[1], createBlankRow()], saved)).toBe(true);
  });

  it('sees a toggled secret flag', () => {
    expect(isDraftModified([createVariable('host', 'localhost', { secret: true }), saved.variables[1]], saved)).toBe(true);
  });

  it('sees an added and a removed variable', () => {
    expect(isDraftModified([...saved.variables, createVariable('token', 'abc')], saved)).toBe(true);
    expect(isDraftModified([saved.variables[0], createBlankRow()], saved)).toBe(true);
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
    expect(prepareDraftSave([...saved.variables, createVariable('api key', 'abc')], saved)).toEqual({ status: 'invalid' });
  });

  it('refuses a draft the environment schema rejects, which the store would otherwise drop', () => {
    const malformed = { ...createVariable('token', 'abc'), uid: 'too-short' };

    expect(prepareDraftSave([...saved.variables, malformed], saved)).toEqual({ status: 'invalid' });
  });
});
