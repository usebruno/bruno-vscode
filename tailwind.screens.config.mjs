// Tailwind for the light screens in src/webview/screens. The palette is VS Code's theme colours and
// nothing else, so a screen cannot paint a colour the user's theme did not choose.

import plugin from 'tailwindcss/plugin';

// Theme colours by their VS Code id. A colour that themes may leave unset maps to what stands in
// for it; without one, an unset border colour would fall back to the text colour.
const THEME_COLORS = {
  'foreground': null,
  'descriptionForeground': null,
  'focusBorder': null,
  'contrastActiveBorder': 'transparent',
  'editor.background': null,
  'sideBar.background': null,
  'panel.border': null,
  'input.background': null,
  'input.foreground': null,
  'input.border': 'transparent',
  'input.placeholderForeground': null,
  'list.hoverBackground': null,
  'list.inactiveSelectionBackground': null,
  'list.inactiveSelectionForeground': 'inherit',
  'badge.background': null,
  'badge.foreground': null,
  'testing.iconPassed': null
};

// `editor.background` is the class suffix `editor-background` and the variable `--vscode-editor-background`
const colors = Object.fromEntries(
  Object.entries(THEME_COLORS).map(([id, fallback]) => {
    const name = id.replaceAll('.', '-');

    return [name, fallback ? `var(--vscode-${name}, ${fallback})` : `var(--vscode-${name})`];
  })
);

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/webview/screens/**/*.{ts,tsx}'],
  theme: {
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      ...colors
    },
    borderColor: ({ theme }) => ({
      ...theme('colors'),
      DEFAULT: colors['panel-border']
    }),
    fontFamily: {
      sans: ['var(--vscode-font-family)'],
      mono: ['var(--vscode-editor-font-family)']
    },
    // Sizes follow the workbench font size instead of the page's root size
    fontSize: {
      xs: 'calc(var(--vscode-font-size) * 0.85)',
      sm: 'calc(var(--vscode-font-size) * 0.92)',
      base: 'var(--vscode-font-size)',
      lg: 'calc(var(--vscode-font-size) * 1.15)'
    }
  },
  plugins: [
    // Masks a secret value shown as plain text; Tailwind has no utility for it
    plugin(({ addUtilities }) => {
      addUtilities({ '.text-security-disc': { '-webkit-text-security': 'disc' } });
    })
  ]
};
