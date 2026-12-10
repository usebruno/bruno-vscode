import isEqual from 'lodash/isEqual';
import type { Environment, EnvironmentVariable } from '../bruno-types';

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
