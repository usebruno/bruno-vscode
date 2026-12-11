import isEqual from 'lodash/isEqual';
import type { Environment, EnvironmentVariable } from '../bruno-types';
import { uuid } from './uuid';

export type NamedVariable = EnvironmentVariable & { name: string };

/** A row without a name is not a variable yet: the table always ends in a blank one. */
export const getNamedVariables = (draft: EnvironmentVariable[]): NamedVariable[] => {
  return draft.filter((variable): variable is NamedVariable => {
    return typeof variable.name === 'string' && variable.name.trim() !== '';
  });
};

/**
 * A draft loses its undefined fields on the way from the webview and the saved variable keeps
 * them. Without this an untouched environment would compare as modified.
 * To Lodash's isEqual { a: undefined } is not equal to { }.
 */
const withoutUnsetFields = (variable: EnvironmentVariable) => {
  return Object.fromEntries(
    Object.entries(variable).filter(
      ([, value]) => value !== undefined
    )
  );
};

/** Whether a variables table differs from what is saved for its environment. */
export const isDraftModified = (draft: EnvironmentVariable[], environment: Environment): boolean => {
  return !isEqual(
    getNamedVariables(draft).map(withoutUnsetFields),
    environment.variables.map(withoutUnsetFields)
  );
};

/**
 * A variable as an export file holds it and an import takes it: a secret keeps its name and loses
 * its value. `withUuid` gives an imported one a uid of its own.
 */
export function buildEnvVariable(options: { envVariable: Partial<EnvironmentVariable>; withUuid: true }): EnvironmentVariable;
export function buildEnvVariable(options: { envVariable: Partial<EnvironmentVariable>; withUuid?: false }): Omit<EnvironmentVariable, 'uid'>;
export function buildEnvVariable({ envVariable: obj, withUuid = false }: { envVariable: Partial<EnvironmentVariable>; withUuid?: boolean }) {
  const envVariable: Omit<EnvironmentVariable, 'uid'> = {
    name: obj.name ?? '',
    value: obj.secret ? '' : (obj.value ?? ''),
    type: 'text',
    enabled: obj.enabled !== false,
    secret: Boolean(obj.secret),
    // 'string' is the implicit default — never materialize it as an explicit @string annotation.
    ...(obj.dataType && obj.dataType !== 'string' ? { dataType: obj.dataType } : {})
  };

  if (!withUuid) {
    return envVariable;
  }

  return {
    uid: uuid(),
    ...envVariable
  };
}
