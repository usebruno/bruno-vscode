import { environmentSchema } from '@usebruno/schema';
import type { Environment, EnvironmentVariable, UID } from '@bruno-types';

import { getNamedVariables, isDraftModified } from '../../utils/environment';
import type { NamedVariable } from '../../utils/environment';
import { validateName, validateNameError, VARIABLE_NAME_REGEX } from '../../utils/regex';

/**
 * The host's reading of the environments a screen works on: which one it shows, what a save
 * would write and whether a name can be taken.
 */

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

export const validateEnvironmentName = (uid: UID | undefined, name: string, environments: Environment[]): string | undefined => {
  if (!name.trim()) {
    return 'Name is required';
  }

  if (!validateName(name)) {
    return validateNameError(name);
  }

  const isTaken = environments.some((environment) => {
    return environment.uid !== uid && environment.name.toLowerCase().trim() === name.toLowerCase().trim();
  });

  if (isTaken) {
    return 'Environment already exists';
  }

  return undefined;
};
