import { postmanToBrunoEnvironment } from '@usebruno/converters';
import { environmentSchema } from '@usebruno/schema';
import type { Environment, EnvironmentVariable, UID } from '@bruno-types';

import { buildEnvVariable, getNamedVariables, isDraftModified } from '../../utils/environment';
import type { NamedVariable } from '../../utils/environment';
import { isObject } from '../../utils/object';
import { sanitizeName, validateName, validateNameError, VARIABLE_NAME_REGEX } from '../../utils/regex';
import { uuid } from '../../utils/uuid';
import { generateUniqueName } from './filesystem';

export type DraftSave =
  | { status: 'unchanged' }
  | { status: 'invalid' }
  | { status: 'ready'; variables: NamedVariable[] };

/** The picked environment while it still exists, else the active one, else the first. */
export const resolveSelectedEnvironment = (environments: Environment[], selectedUid: UID | null, activeUid: UID | null): Environment | undefined => {
  return environments.find((environment) => environment.uid === selectedUid)
    ?? environments.find((environment) => environment.uid === activeUid)
    ?? environments[0];
};

/**
 * What saving `draft` over `environment` comes to. The store drops an environment that fails the
 * schema when it writes, so a draft is checked against the schema before it is handed over.
 */
export const prepareDraftSave = (draft: EnvironmentVariable[], environment: Environment): DraftSave => {
  if (!isDraftModified(draft, environment)) {
    return { status: 'unchanged' };
  }

  const variables = getNamedVariables(draft);
  const hasInvalidName = variables.some((variable) => !VARIABLE_NAME_REGEX.test(variable.name));

  if (hasInvalidName || !environmentSchema.isValidSync({ ...environment, variables })) {
    return { status: 'invalid' };
  }

  return { status: 'ready', variables };
};

/** Two names that differ only in case or in the spaces around them are the same name. */
const normaliseName = (name: string): string => name.toLowerCase().trim();

export const validateEnvironmentName = (uid: UID | undefined, name: string, environments: Environment[]): string | undefined => {
  if (!name.trim()) {
    return 'Name is required';
  }

  if (!validateName(name)) {
    return validateNameError(name);
  }

  const isTaken = environments.some((environment) => {
    return environment.uid !== uid && normaliseName(environment.name) === normaliseName(name);
  });

  if (isTaken) {
    return 'Environment already exists';
  }

  return undefined;
};

export type ImportedEnvironment = Pick<Environment, 'name' | 'variables'>;

export interface EnvironmentImport {
  environments: ImportedEnvironment[];
  /** How many environments were left out for having no name. */
  unnamedCount: number;
}

/** An environment read from a file, before its name is checked. */
interface ParsedEnvironment {
  name: unknown;
  variables: EnvironmentVariable[];
}

/**
 * The name a file gives an environment, or null when it cannot be used: blank, or neither text
 * nor a number.
 */
const readEnvironmentName = (name: unknown): string | null => {
  if (typeof name === 'string') {
    return name.trim() === '' ? null : name;
  }

  if (typeof name === 'number' && Number.isFinite(name)) {
    return String(name);
  }

  return null;
};

const isBrunoExport = (value: unknown): boolean => {
  return isObject(value) && isObject(value.info) && value.info.type === 'bruno-environment';
};

const readBrunoEnvironment = (environment: unknown): ParsedEnvironment => {
  if (!isObject(environment)) {
    throw new Error('expected an object');
  }

  const { name, variables } = environment;

  if (!Array.isArray(variables)) {
    throw new Error('missing or invalid variables array');
  }

  variables.forEach((variable: unknown, index) => {
    if (!isObject(variable)) {
      throw new Error(`variable ${index + 1} is not an object`);
    }

    if (!variable.name || typeof variable.name !== 'string') {
      throw new Error(`variable ${index + 1} has no name`);
    }
  });

  return {
    name,
    // Only the name was checked: `buildEnvVariable` settles the other fields
    variables: variables.map((envVariable: Partial<EnvironmentVariable>) => {
      return buildEnvVariable({ envVariable, withUuid: true });
    })
  };
};

/** A Bruno export is one environment, a list of them, or a list under `environments`. */
const readBrunoEnvironments = (content: Record<string, unknown> | unknown[]): ParsedEnvironment[] => {
  const list = Array.isArray(content)
    ? content
    : isBrunoExport(content) ? content.environments : undefined;

  if (!Array.isArray(list)) {
    return [readBrunoEnvironment(content)];
  }

  return list.map((environment: unknown, index) => {
    try {
      return readBrunoEnvironment(environment);
    } catch (error) {
      throw new Error(`environment ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
};

const isPostmanExport = (content: Record<string, unknown> | unknown[]): boolean => {
  if (Array.isArray(content)) {
    return !content.some((environment: unknown) => isBrunoExport(environment));
  }

  return !isBrunoExport(content) && Boolean(content.id && content.values);
};

/**
 * The environments in import files, each `text` the JSON of a Bruno or a Postman export. Each file
 * is read as what it is, so the two can be imported together.
 */
export const readEnvironmentsToImport = (files: { fileName: string; text: string }[]): EnvironmentImport => {
  const contents = files.map(({ fileName, text }) => {
    let content: unknown;

    try {
      content = JSON.parse(text);
    } catch {
      throw new Error(`Unable to parse JSON file: ${fileName}`);
    }

    if (!isObject(content)) {
      throw new Error(`Failed to process ${fileName}: expected an environment`);
    }

    return { fileName, content };
  });

  const imported = contents.flatMap(({ fileName, content }): ParsedEnvironment[] => {
    try {
      return isPostmanExport(content)
        ? [postmanToBrunoEnvironment(content) as ParsedEnvironment]
        : readBrunoEnvironments(content);
    } catch (error) {
      throw new Error(`Failed to process ${fileName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const environments = imported.flatMap(({ name, variables }): ImportedEnvironment[] => {
    const environmentName = readEnvironmentName(name);

    return environmentName === null ? [] : [{ name: environmentName, variables }];
  });

  return { environments, unnamedCount: imported.length - environments.length };
};

/**
 * The environments an import adds beside `existing`: each with a uid of its own, whatever the file
 * said, and a name no other has.
 */
export function prepareEnvironmentsForImport(
  importedEnvironments: ImportedEnvironment[],
  existingEnvironments: Environment[]
): Environment[] {
  const takenNames = existingEnvironments.map(({ name }) => normaliseName(name));

  return importedEnvironments.map(({ name, variables }) => {
    const environment = {
      uid: uuid(),
      name: generateUniqueName(
        sanitizeName(name),
        (candidate) => takenNames.includes(normaliseName(candidate))
      ),
      variables
    };

    // The store drops an environment that fails the schema silently
    if (!environmentSchema.isValidSync(environment)) {
      throw new Error(`"${name}" is not a valid environment`);
    }

    takenNames.push(normaliseName(environment.name));

    return environment;
  });
}

export type EnvironmentExportFormat = 'single-object' | 'single-file' | 'folder';

export interface EnvironmentExport {
  /** The folder the files go in, when the format is one file per environment. */
  folder?: string | undefined;
  files: { fileName: string; content: unknown }[];
}

export interface EnvironmentExportOptions {
  format: EnvironmentExportFormat;
  /** The name of the file or folder that holds more than one environment. */
  baseName: string;
  /** What the target folder already holds. */
  existingFileNames: string[];
  exportedUsing: string;
}

export function buildEnvironmentExport(
  environments: Environment[],
  { format, baseName, existingFileNames, exportedUsing }: EnvironmentExportOptions
): EnvironmentExport {
  const info = {
    type: 'bruno-environment',
    exportedAt: new Date().toISOString(),
    exportedUsing
  };
  /** Returns a name not already in `takenNames`. */
  const createUniqueName = (name: string, extension: string, takenNames: string[]): string => {
    // Compared without case: on some filesystems `Dev.json` and `dev.json` are one file
    const isTaken = (candidate: string) => {
      const candidateName = `${candidate}${extension}`.toLowerCase();

      return takenNames.some((takenName) => takenName.toLowerCase() === candidateName);
    };

    return `${generateUniqueName(name, isTaken)}${extension}`;
  };

  const environmentsToExport = environments.map(({ name, variables }) => ({
    name,
    variables: variables.map((envVariable) => buildEnvVariable({ envVariable }))
  }));

  if (format === 'single-file') {
    return {
      files: [
        {
          fileName: createUniqueName(baseName, '.json', existingFileNames),
          content: {
            info,
            environments: environmentsToExport
          }
        }
      ]
    };
  }

  const newFolder = format === 'folder' ? createUniqueName(baseName, '', existingFileNames) : undefined;
  // A new folder holds nothing yet
  const takenNames = newFolder ? [] : [...existingFileNames];
  const files: EnvironmentExport['files'] = [];

  for (const environment of environmentsToExport) {
    const fileName = createUniqueName(
      environment.name.replace(/[^a-zA-Z0-9-_]/g, '_') || 'environment',
      '.json',
      takenNames
    );

    // The next file must not take this name
    takenNames.push(fileName);
    files.push({ fileName, content: { ...environment, info } });
  }

  return { folder: newFolder, files };
}
