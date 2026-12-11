---
paths:
  - "src/webview/screens/**/*"
  - "rsbuild.screens.config.mjs"
  - "tailwind.screens.config.mjs"
---

# Light screens

Small webviews that render what the host sends and post the user's actions back. They replace the
full app view by view and share nothing with it at run time. `.claude/rules/webview.md` also
attaches to these files but describes the full app; where the two differ, this file wins.

- **Build**: one folder per screen with `index.tsx` as the entry; `rsbuild.screens.config.mjs`
  emits exactly `dist/screens/<screen>.js` and `.css`, which `WebviewHelper.getHtmlForScreen`
  loads. A new screen is added in both places.
- **Imports**: `src/utils` (as `@bruno-utils/…`), `@bruno-types` (types only), `@usebruno/*`, and a full-app module
  whose imports reach no store, styled-components or component (`utils/codemirror/autocomplete.ts`),
  by relative path. Never `src/extension`. Shared pieces sit beside the screens (`ipc.ts`,
  `editor/` for CodeMirror).
- **State**: the host sends the whole state (`main:<screen>-state`) and the screen's root
  component keeps the last one in `useState`; nothing below it copies host data. The webview is
  destroyed when hidden, so it posts `<screen>:ready` on every load. No store; other `useState`
  only for what may be lost when the tab is hidden (a search filter). A user action is a message
  (`<screen>:<verb>`), and its result is the next state.
- **Edits**: the root shows an edit at once and posts it; the host keeps the draft and does not
  answer. Save, reset and validation are the host's.
- **Messages**: the unions for both directions are defined once in `src/bruno-types`.
- **Native first**: prompts, confirmations, file pickers and notifications are the host's, and
  a right-click menu is a `webview/context` contribution fed by `data-vscode-context`. A screen
  draws no modal, toast or menu.
- **Styling**: Tailwind classes only; the content security policy allows no inline `style`.
  Colours come only from the palette in `tailwind.screens.config.mjs`: every VS Code theme
  colour (`styles/theme-colors.mjs`), named by id (`editor.background` is `bg-editor-background`).
  Flag an arbitrary value (`bg-[#1e1e1e]`, `w-[30%]`), a hardcoded colour in a stylesheet, or a
  `dark:` variant; what Tailwind lacks becomes a named utility in that config. A stylesheet is
  only for a library's own elements, and every stylesheet lives in `screens/styles/`.
- **High contrast**: those themes set no hover or selection background, so what a background
  marks also carries an outline in `contrastActiveBorder`. Check a change to a screen's look in a
  dark, a light and a high contrast theme.
- **Accessibility**: every control has an accessible name and works by keyboard alone, with a
  visible focus ring and no Tab trap. An error or a state is text or ARIA, never colour or a
  hover tooltip alone; what a pointer opens by hovering has a key too. Focus moves somewhere
  sensible when the focused element is removed, and comes back to it after a native prompt
  (`utils/focus.ts`).
- **Weight**: a new dependency needs a reason and its size stated. No Monaco, no component
  library, no low-adoption packages.
- **Test ids**: unique per rendered item; keep the full app's ids where the element still exists.
