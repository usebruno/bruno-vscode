const INVALID_CHARACTERS = /[<>:"/\\|?*\x00-\x1F]/g; // replace invalid characters with hyphens
const RESERVED_DEVICE_NAMES = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;
const FIRST_CHARACTER = /^[^\s\-<>:"/\\|?*\x00-\x1F]/; // no space, hyphen and `INVALID_CHARACTERS`
const MIDDLE_CHARACTERS = /^[^<>:"/\\|?*\x00-\x1F]*$/; // no `INVALID_CHARACTERS`
const LAST_CHARACTER = /[^.\s<>:"/\\|?*\x00-\x1F]$/; // no dot, space and `INVALID_CHARACTERS`

export const VARIABLE_NAME_REGEX = /^[\w-.]*$/;
/** Each `{{name}}` in a text. */
export const VARIABLE_REFERENCE_REGEX = /\{\{([^}]+)\}\}/g;

export const sanitizeName = (name: string): string => {
  return name
    .replace(INVALID_CHARACTERS, '-') // replace invalid characters with hyphens
    .replace(/^[\s\-]+/, '') // remove leading spaces and hyphens
    .replace(/[.\s]+$/, ''); // remove trailing dots and spaces
};

export const validateName = (name: string | undefined): boolean => {
  if (!name) {
    return false;
  }

  // max name length
  if (name.length > 255) {
    return false;
  }

  // windows reserved names
  if (RESERVED_DEVICE_NAMES.test(name)) {
    return false;
  }

  return (
    FIRST_CHARACTER.test(name)
    && MIDDLE_CHARACTERS.test(name)
    && LAST_CHARACTER.test(name)
  );
};

export const validateNameError = (name: string | undefined): string => {
  if (!name) {
    return 'Name cannot be empty.';
  }

  if (name.length > 255) {
    return 'Name cannot exceed 255 characters.';
  }

  if (RESERVED_DEVICE_NAMES.test(name)) {
    return 'Name cannot be a reserved device name.';
  }

  if (!FIRST_CHARACTER.test(name[0])) {
    return `Special characters aren't allowed in the name. Invalid character '${name[0]}'.`;
  }

  for (let i = 1; i < name.length - 1; i++) {
    if (!MIDDLE_CHARACTERS.test(name[i])) {
      return `Special characters aren't allowed in the name. Invalid character '${name[i]}'.`;
    }
  }

  if (!LAST_CHARACTER.test(name[name.length - 1])) {
    return `Special characters aren't allowed in the name. Invalid character '${name[name.length - 1]}'.`;
  }

  return '';
};
