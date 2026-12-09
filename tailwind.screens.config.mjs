// Tailwind for the light screens in src/webview/screens. The palette is VS Code's theme colours and
// nothing else, so a screen cannot paint a colour the user's theme did not choose.

import THEME_COLORS from './src/webview/screens/styles/theme-colors.mjs';

// `editor.background` is the class suffix `editor-background`. In a webview the variable takes a
// dash for the id's first dot only: `--vscode-editor-background`, `--vscode-checkbox-disabled.background`.
const getClassSuffix = (id) => id.replaceAll('.', '-');
const getVariable = (id) => `--vscode-${id.replace('.', '-').replaceAll('.', '\\.')}`;

const colors = Object.fromEntries(THEME_COLORS.map((id) => [getClassSuffix(id), `var(${getVariable(id)})`]));

// A theme may leave a colour out (`input.border`, `contrastBorder`). A border or outline would
// then be drawn in the text colour, so there a missing colour is transparent.
const lineColors = Object.fromEntries(THEME_COLORS.map((id) => [getClassSuffix(id), `var(${getVariable(id)}, transparent)`]));

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/webview/screens/**/*.{ts,tsx}'],
  theme: {
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      inherit: 'inherit',
      ...colors
    },
    borderColor: {
      transparent: 'transparent',
      current: 'currentColor',
      ...lineColors,
      DEFAULT: colors['panel-border']
    },
    outlineColor: ({ theme }) => theme('borderColor'),
    ringColor: ({ theme }) => ({
      ...theme('borderColor'),
      DEFAULT: colors.focusBorder
    }),
    fontFamily: {
      sans: ['var(--vscode-font-family)'],
      mono: ['var(--vscode-editor-font-family)']
    },
    // Sizes follow the workbench font size instead of the page's root size
    fontSize: {
      'xs': 'calc(var(--vscode-font-size) * 0.85)',
      'sm': 'calc(var(--vscode-font-size) * 0.92)',
      'base': 'var(--vscode-font-size)',
      'lg': 'calc(var(--vscode-font-size) * 1.15)',
      'xl': 'calc(var(--vscode-font-size) * 1.3)',
      '2xl': 'calc(var(--vscode-font-size) * 1.5)',
      'editor': 'var(--vscode-editor-font-size)'
    }
  }
};
