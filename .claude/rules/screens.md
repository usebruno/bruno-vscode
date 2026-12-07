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
- **Imports**: `src/utils`, `@bruno-types` (types only) and `@usebruno/*`. Never the rest of
  `src/webview` or `src/extension`.
- **State**: the host sends the whole state (`main:<screen>-state`) and the entry renders it. The
  webview is destroyed when hidden, so it posts `<screen>:ready` on every load. No store, no copy
  of host data in a component; `useState` only for what may be lost when the tab is hidden (a
  search filter). A user action is a message (`<screen>:<verb>`), and its result is the next state.
- **Messages**: the unions for both directions are defined once in `src/bruno-types`.
- **Native first**: prompts, confirmations, file pickers and notifications are the host's. A
  screen draws no modal or toast.
- **Styling**: Tailwind classes only; the content security policy allows no inline `style`.
  Colours come only from the palette in `tailwind.screens.config.mjs`, which holds VS Code theme
  colours named by id (`editor.background` is `bg-editor-background`). Flag an arbitrary value
  (`bg-[#1e1e1e]`, `w-[30%]`), a hardcoded colour in `tailwind.css`, or a `dark:` variant; what
  Tailwind lacks becomes a named utility in that config.
- **High contrast**: those themes set no hover or selection background, so what a background
  marks also carries an outline in `contrastActiveBorder`. Check a change to a screen's look in a
  dark, a light and a high contrast theme.
- **Weight**: a new dependency needs a reason and its size stated. No Monaco, no component
  library, no low-adoption packages.
- **Test ids**: unique per rendered item; keep the full app's ids where the element still exists.
