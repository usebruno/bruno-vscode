import { describe, expect, it } from 'vitest';
import type { Environment, EnvironmentVariable } from '../../bruno-types';
import {
  buildEnvironmentExport,
  prepareDraftSave,
  prepareEnvironmentsForImport,
  readEnvironmentsToImport,
  resolveSelectedEnvironment,
  validateEnvironmentName
} from './environment';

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

describe('readEnvironmentsToImport', () => {
  const toFile = (fileName: string, content: unknown) => ({
    fileName,
    text: JSON.stringify(content)
  });
  const exportEnv = (name: string) => ({
    name,
    variables: [{
      uid: uid('from-file'),
      name: 'host',
      value: 'localhost',
      enabled: true,
      secret: false,
      type: 'text'
    }],
    info: { type: 'bruno-environment' }
  });

  it('reads one environment, a list of them and a list under `environments`', () => {
    const single = readEnvironmentsToImport([
      toFile('dev.json', exportEnv('Dev'))
    ]);
    const list = readEnvironmentsToImport([
      toFile('all.json', [
        exportEnv('Dev'),
        exportEnv('Prod')
      ])
    ]);
    const wrapped = readEnvironmentsToImport([
      toFile('all.json', {
        info: { type: 'bruno-environment' },
        environments: [exportEnv('Dev'), exportEnv('Prod')]
      })
    ]);

    expect(single.environments.map(({ name }) => name)).toEqual(['Dev']);
    expect(list.environments.map(({ name }) => name)).toEqual(['Dev', 'Prod']);
    expect(wrapped.environments.map(({ name }) => name)).toEqual(['Dev', 'Prod']);
  });

  it('reads several files in the order given', () => {
    const { environments } = readEnvironmentsToImport([
      toFile('dev.json', exportEnv('Dev')),
      toFile('prod.json', exportEnv('Prod'))
    ]);

    expect(environments.map(({ name }) => name)).toEqual(['Dev', 'Prod']);
  });

  it('gives every variable a uid of its own, whatever the file says', () => {
    const { environments: [environment] } = readEnvironmentsToImport([
      toFile('dev.json', exportEnv('Dev'))
    ]);

    expect(environment.variables[0].uid).toHaveLength(21);
    expect(environment.variables[0].uid).not.toBe(uid('from-file'));
  });

  it('leaves out an environment without a name it can use, and counts it', () => {
    const result = readEnvironmentsToImport([
      toFile('envs.json', [
        exportEnv('Dev'),
        { variables: [] },
        { name: '   ', variables: [] },
        { name: { first: 'Prod' }, variables: [] }
      ])
    ]);

    expect(result.environments.map(({ name }) => name)).toEqual(['Dev']);
    expect(result.unnamedCount).toBe(3);
  });

  it('reads a name that is a number as text', () => {
    const { environments } = readEnvironmentsToImport([
      toFile('dev.json', { name: 2026, variables: [] })
    ]);

    expect(environments.map(({ name }) => name)).toEqual(['2026']);
  });

  it('reads a Postman environment', () => {
    const { environments: [environment] } = readEnvironmentsToImport([
      toFile('postman.json', {
        id: 'abc',
        name: 'Postman Env',
        values: [
          { key: 'host', value: 'localhost', enabled: true },
          { key: 'token', value: 'abc', type: 'secret' }
        ]
      })
    ]);

    expect(environment.name).toBe('Postman Env');
    expect(environment.variables).toMatchObject([
      { name: 'host', value: 'localhost', enabled: true, secret: false },
      { name: 'token', secret: true }
    ]);
  });

  it('reads a Postman and a Bruno file together, whichever comes first', () => {
    const postman = toFile('postman.json', {
      id: 'abc',
      name: 'Postman Env',
      values: [
        { key: 'host', value: 'localhost' }
      ]
    });
    const bruno = toFile('dev.json', exportEnv('Dev'));

    for (const files of [[postman, bruno], [bruno, postman]]) {
      const { environments, unnamedCount } = readEnvironmentsToImport(files);

      expect(environments.map(({ name }) => name)).toEqual(
        files.map(({ fileName }) => fileName === 'dev.json' ? 'Dev' : 'Postman Env')
      );
      expect(environments).toMatchObject([{ variables: [{ name: 'host' }] }, { variables: [{ name: 'host' }] }]);
      expect(unnamedCount).toBe(0);
    }
  });

  it('leaves out a Postman environment without a name, and counts it', () => {
    const result = readEnvironmentsToImport([
      toFile('postman.json', { id: 'abc', values: [] })
    ]);

    expect(result).toEqual({ environments: [], unnamedCount: 1 });
  });

  it('names the file that is not JSON', () => {
    expect(() => readEnvironmentsToImport([
      { fileName: 'broken.json', text: '{' }
    ])).toThrow('Unable to parse JSON file: broken.json');
  });

  it('names the file and the environment that cannot be read', () => {
    expect(() => readEnvironmentsToImport([
      toFile('bad.json', 'text')
    ])).toThrow('Failed to process bad.json: expected an environment');

    expect(() => readEnvironmentsToImport([
      toFile('bad.json', { name: 'Dev' })
    ])).toThrow('Failed to process bad.json: missing or invalid variables array');

    expect(() => readEnvironmentsToImport([
      toFile('bad.json', [
        exportEnv('Dev'),
        {
          name: 'Prod',
          variables: [{ value: 'x' }]
        }
      ])
    ])).toThrow('Failed to process bad.json: environment 2: variable 1 has no name');
  });
});

describe('prepareEnvironmentsForImport', () => {
  it('gives each environment a uid of its own and keeps its variables', () => {
    const variables = [createVariable('host', 'localhost')];
    const [environment] = prepareEnvironmentsForImport([{ name: 'Dev', variables }], []);

    expect(environment.uid).toHaveLength(21);
    expect(environment).toMatchObject({ name: 'Dev', variables });
  });

  it('renames an environment whose name is taken, also by one imported with it', () => {
    const environments = prepareEnvironmentsForImport(
      [
        { name: 'Dev', variables: [] },
        { name: 'Dev', variables: [] },
        { name: 'Prod', variables: [] }
      ],
      [createEnvironment('Dev')]
    );

    expect(environments.map(({ name }) => name)).toEqual([
      'Dev copy',
      'Dev copy 2',
      'Prod'
    ]);
  });

  it('takes a name as taken whatever its case or the spaces around it', () => {
    const environments = prepareEnvironmentsForImport(
      [
        { name: 'dev', variables: [] },
        { name: ' DEV ', variables: [] }
      ],
      [createEnvironment('Dev')]
    );

    expect(environments.map(({ name }) => name)).toEqual([
      'dev copy',
      'DEV copy 2'
    ]);
  });

  it('replaces the characters a name cannot have', () => {
    const [environment] = prepareEnvironmentsForImport(
      [
        { name: 'dev/test', variables: [] }
      ],
      []
    );

    expect(environment.name).toBe('dev-test');
  });

  it('refuses an environment the store would drop', () => {
    const malformed = {
      ...createVariable('token', 'abc'),
      uid: 'too-short'
    };

    expect(() => prepareEnvironmentsForImport(
      [
        { name: 'Dev', variables: [malformed] }
      ],
      []
    )).toThrow('"Dev" is not a valid environment');
  });
});

describe('buildEnvironmentExport', () => {
  const EXPORTED_USING = 'Bruno VS Code Extension/v1.2.3';

  const dev = createEnvironment('Dev', [
    createVariable('host', 'localhost'),
    createVariable('token', 'abc', { secret: true })
  ]);
  const prod = createEnvironment('Prod');

  // What a file holds of each: no uids, and a secret without its value
  const exportedDev = {
    name: 'Dev',
    variables: [
      { name: 'host', value: 'localhost', type: 'text', enabled: true, secret: false },
      { name: 'token', value: '', type: 'text', enabled: true, secret: true }
    ]
  };
  const exportedProd = { name: 'Prod', variables: [] };

  const info = {
    type: 'bruno-environment',
    exportedAt: expect.any(String),
    exportedUsing: EXPORTED_USING
  };

  it('writes one environment as an object named after it, without uids or secret values', () => {
    expect(
      buildEnvironmentExport(
        [dev],
        'single-object',
        'bruno-global-environments',
        [],
        EXPORTED_USING
      )
    ).toEqual({
      folder: undefined,
      files: [{
        fileName: 'Dev.json',
        content: { ...exportedDev, info }
      }]
    });
  });

  it('writes several environments into one file', () => {
    const { folder, files } = buildEnvironmentExport(
      [dev, prod],
      'single-file',
      'bruno-global-environments',
      [],
      EXPORTED_USING
    );

    expect(folder).toBeUndefined();
    expect(files).toEqual([{
      fileName: 'bruno-global-environments.json',
      content: {
        info,
        environments: [exportedDev, exportedProd]
      }
    }]);
  });

  it('writes several environments as a file each, in a folder', () => {
    const { folder, files } = buildEnvironmentExport([dev, prod], 'folder', 'bruno-global-environments', [], EXPORTED_USING);

    expect(folder).toBe('bruno-global-environments');
    expect(files).toEqual([
      { fileName: 'Dev.json', content: { ...exportedDev, info } },
      { fileName: 'Prod.json', content: { ...exportedProd, info } }
    ]);
  });

  it('takes a name the target folder does not hold, whatever its case', () => {
    expect(
      buildEnvironmentExport(
        [dev],
        'single-object',
        'bruno-global-environments',
        ['dev.json'],
        EXPORTED_USING
      ).files[0].fileName
    ).toBe('Dev copy.json');

    expect(
      buildEnvironmentExport(
        [dev, prod],
        'single-file',
        'bruno-global-environments',
        ['bruno-global-environments.json'],
        EXPORTED_USING
      ).files[0].fileName
    ).toBe('bruno-global-environments copy.json');

    const inFolder = buildEnvironmentExport(
      [dev, prod],
      'folder',
      'bruno-global-environments',
      ['bruno-global-environments', 'Dev.json'],
      EXPORTED_USING
    );

    expect(inFolder.folder).toBe('bruno-global-environments copy');
    expect(inFolder.files.map(({ fileName }) => fileName)).toEqual(['Dev.json', 'Prod.json']);
  });

  it('keeps apart two environments whose names make the same file name', () => {
    const { files } = buildEnvironmentExport(
      [createEnvironment('a b'), createEnvironment('a_b')],
      'folder',
      'bruno-global-environments',
      [],
      EXPORTED_USING
    );

    expect(files.map(({ fileName }) => fileName)).toEqual(['a_b.json', 'a_b copy.json']);
  });
});
