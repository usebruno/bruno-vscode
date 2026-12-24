import { escapeRegExp } from 'lodash';
import { valueToString } from '@usebruno/common/utils';
import EnvironmentSecretsStore from '../../store/env-secrets';
import { globalEnvironmentsStore } from '../../store/global-environments';
import { getDotEnvVars } from '../../store/process-env';
import { decryptStringSafe } from '../../utils/encryption';
import type { CollectionRoot } from '../../views/NativeSidebarViewProvider';
import { listEnvironments } from './environments';

/** A value the model is not shown, and the variable it is named after instead. */
export interface Secret {
  name: string;
  value: string;
}

/** A shorter value turns up in a response by chance, and masking it there would garble the response. */
const MIN_SECRET_CHARS = 4;

/** A `.env` file also holds ports, flags and the like, which nobody marked as secret: only its longer values are taken for secrets. */
const MIN_DOTENV_CHARS = 8;

/**
 * The values a request sent in `collection` can carry that the model must not read: the secret
 * variables of the collection's environments and of the global environments, and the collection's `.env` file.
 */
export async function readSecrets(collection: CollectionRoot | undefined): Promise<Secret[]> {
  const secrets = globalEnvironmentsStore.getGlobalEnvironments().flatMap(({ variables }) =>
    variables.flatMap(({ name, value, secret }) => (secret && name
      ? [{ name, value: valueToString(value) }]
      : []
    ))
  );

  if (collection) {
    const store = new EnvironmentSecretsStore();

    for (const name of await listEnvironments(collection)) {
      // The store keeps them encrypted, and as text whatever their data type.
      secrets.push(
        ...store.getEnvSecrets(collection.uri.fsPath, { name })
          .map((secret) => ({
            name: secret.name,
            value: decryptStringSafe(secret.value).value
          }))
      );
    }
  }

  const dotEnv = Object.entries(collection ? getDotEnvVars(collection.uid) : {})
    .flatMap(([name, value]) =>
      value && value.length >= MIN_DOTENV_CHARS ? [{ name: `process.env.${name}`, value }] : []
    );

  return [...secrets.filter(({ value }) => value.length >= MIN_SECRET_CHARS), ...dotEnv];
}

/** A pattern for `value` as hexadecimal of `digits` digits, in either case. */
const getHexPattern = (value: number, digits: number): string =>
  value.toString(16).padStart(digits, '0').replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);

/**
 * A pattern for one character of a secret, however a response writes it: as it is, percent-encoded
 * as in a URL, or escaped as in JSON text. Encoders differ in which characters they encode, so
 * every character is free to come in any of its forms.
 */
function getCharPattern(char: string): string {
  if (/^[A-Za-z0-9]$/.test(char)) {
    return char;
  }

  const forms = [
    escapeRegExp(char),
    Array.from(new TextEncoder().encode(char), (byte) => `%${getHexPattern(byte, 2)}`).join(''),
    char.split('').map((unit) => `\\\\u${getHexPattern(unit.charCodeAt(0), 4)}`).join(''),
    escapeRegExp(JSON.stringify(char).slice(1, -1))
  ];
  if (char === '/') {
    forms.push('\\\\/');
  }
  if (char === ' ') {
    forms.push('\\+');
  }

  return `(?:${forms.join('|')})`;
}

/**
 * A copy of `value` in which every secret, wherever it stands in a string or a number, reads
 * `[secret: <name>]`. Object keys are left as they are.
 */
export function maskSecrets<T>(value: T, secrets: Secret[]): T {
  // The first of two variables with one value names it. The longest goes first, so that a secret which contains another is masked whole.
  const distinct = secrets
    .filter((secret, index) => secret.value && secrets.findIndex((other) => other.value === secret.value) === index)
    .sort((a, b) => b.value.length - a.value.length);

  if (!distinct.length) {
    return value;
  }

  // One group per secret, in one pass, so that no mask is masked again.
  const pattern = new RegExp(distinct.map((secret) => `(${Array.from(secret.value, getCharPattern).join('')})`).join('|'), 'g');
  const maskText = (text: string) =>
    text.replace(pattern, (_match, ...groups: unknown[]) => `[secret: ${distinct[groups.findIndex((group) => group !== undefined)].name}]`);

  const mask = (part: unknown): unknown => {
    if (typeof part === 'string') {
      return maskText(part);
    }

    if (typeof part === 'number') {
      const text = maskText(String(part));

      return text === String(part) ? part : text;
    }

    if (Array.isArray(part)) {
      return part.map(mask);
    }

    if (part && typeof part === 'object') {
      return Object.fromEntries(Object.entries(part).map(([key, inner]) => [key, mask(inner)]));
    }

    return part;
  };

  return mask(value) as T;
}
