import { describe, expect, it } from 'vitest';
import type { Environment, EnvironmentVariable } from '../bruno-types';
import { buildEnvVariable, isDraftModified } from './environment';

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

  it('treats a field set to undefined in the webview as unset', () => {
    expect(
      isDraftModified(
        [
          { ...saved.variables[0], dataType: undefined },
          saved.variables[1]
        ],
        saved
      )
    ).toBe(false);
  });

  it('sees an edited value', () => {
    expect(
      isDraftModified(
        [
          createVariable('host', 'example.com'),
          saved.variables[1], createBlankRow()
        ],
        saved
      )
    ).toBe(true);
  });

  it('sees a toggled secret flag', () => {
    expect(
      isDraftModified(
        [
          createVariable('host', 'localhost', { secret: true }),
          saved.variables[1]
        ],
        saved
      )
    ).toBe(true);
  });

  it('sees an added and a removed variable', () => {
    expect(
      isDraftModified(
        [...saved.variables, createVariable('token', 'abc')],
        saved
      )
    ).toBe(true);
    expect(
      isDraftModified(
        [saved.variables[0], createBlankRow()],
        saved
      )
    ).toBe(true);
  });
});

describe('buildEnvVariable', () => {
  it('drops the uid and keeps what a file holds', () => {
    expect(
      buildEnvVariable({ envVariable: createVariable('host', 'localhost', { enabled: false }) })
    ).toEqual({
      name: 'host',
      value: 'localhost',
      type: 'text',
      enabled: false,
      secret: false
    });
  });

  it('keeps the name of a secret and not its value', () => {
    expect(
      buildEnvVariable({ envVariable: createVariable('token', 'abc', { secret: true }) })
    ).toMatchObject({
      name: 'token',
      value: '',
      secret: true
    });
  });

  it('keeps a data type other than string', () => {
    expect(
      buildEnvVariable({ envVariable: createVariable('port', '80', { dataType: 'number' }) })
    ).toMatchObject({ dataType: 'number' });
    expect(
      buildEnvVariable({ envVariable: createVariable('host', 'x', { dataType: 'string' }) })
    ).not.toHaveProperty('dataType');
  });

  it('gives an imported variable a uid of its own', () => {
    const variable = buildEnvVariable({ envVariable: { uid: uid('from-file'), name: 'host', value: 'x' }, withUuid: true });

    expect(variable.uid).toHaveLength(21);
    expect(variable.uid).not.toBe(uid('from-file'));
    expect(variable).toMatchObject({ name: 'host', value: 'x', enabled: true, secret: false });
  });
});
