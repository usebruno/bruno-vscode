import { customAlphabet } from 'nanoid';

// https://github.com/ai/nanoid/blob/main/url-alphabet/index.js, without `_` and `-`
const URL_ALPHABET = 'useandom26T198340PX75pxJACKVERYMINDBUSHWOLFGQZbfghjklqvwyzrict';

const generate = customAlphabet(URL_ALPHABET, 21);

export const uuid = (): string => generate();
