import isEqual from 'lodash/isEqual';

import { environmentSchema } from '@usebruno/schema';
import type { Environment, EnvironmentVariable, UID } from '@bruno-types';

import { VARIABLE_NAME_REGEX } from '../../utils/regex';

/**
 * The host's reading of an environment being edited: which one a screen shows, whether its
 * variables table differs from what is saved, and what a save would write.
 */

type NamedVariable = EnvironmentVariable & { name: string };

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

/** A row without a name is not a variable yet: the table always ends in a blank one. */
const getNamedVariables = (draft: EnvironmentVariable[]): NamedVariable[] => {
  return draft.filter((variable): variable is NamedVariable => {
    return typeof variable.name === 'string' && variable.name.trim() !== ''
  });
};

export const isDraftModified = (draft: EnvironmentVariable[], environment: Environment): boolean => {
  return !isEqual(getNamedVariables(draft), environment.variables);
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
