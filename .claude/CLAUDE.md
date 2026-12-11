# Project Guide

Bruno for VS Code: the Bruno API client as a VS Code extension, in TypeScript — an extension host
plus a React webview ported from the desktop app. It is a **client**: it sends requests and renders
responses (auth, params, headers, bodies, environments, cookies). Judge every behaviour by "what
should a *client* do here?" — surface malformed or hostile responses clearly and stay robust; don't
enforce server-side correctness. Feature behaviour follows the Bruno desktop app
(`.claude/rules/app-parity.md`).

## Direction: native components first

The extension is moving off the heavy webview. Native VS Code components where they fit (the
sidebar already is: a tree view, commands, quick picks and VS Code's own dialogs); light webviews —
small screens that render what the host sends them — elsewhere; the host owns state. The Redux
store is being reduced with a view to removing it, and `retainContextWhenHidden` (today on every
full-app panel) is to be dropped as the host takes over, so a webview must be rebuildable from host state.
Existing code is not wrong, but **new code must not deepen the webview, Redux or retained-context
dependency**: new state lives in the host and reaches a webview as a message; a new screen is
native, or a light webview the host can rebuild on demand (`src/webview/screens`). What to do and
what to flag: `.claude/rules/extension-host.md`, `.claude/rules/webview.md` and
`.claude/rules/screens.md`.

## Quick commands

```bash
npm run build            # extension (esbuild) + webview (rsbuild: the full app and the light screens) into dist/
npm run dev              # both in watch mode (POSIX shells; on Windows run dev:extension and the two halves of dev:webview in separate terminals); then F5 "Run Bruno Extension"
npm run typecheck        # tsc for src/ and for tests/e2e (CI runs this)
npm run test             # vitest unit tests, src/**/*.{spec,test}.ts (CI runs this)
npm run test:e2e -- tests/e2e/sidebar/sidebar-actions.test.ts   # one Playwright spec
npm run package          # .vsix via vsce (CI runs this)
```

Node 22, `npm ci`. The e2e tests load `dist/`, so rebuild before running them. **Never run the
whole e2e suite locally** (one VS Code window per worker, fifty-odd specs) and CI does not run it
either: run the spec you touched and the specs that share the code you changed, and say which ran.
There is no ESLint or Prettier config (`npm run lint` matches no files), so mechanical style is
read by hand against `CODING_STANDARDS.md`: match the surrounding file.

## Key architecture

- **Entry** `src/extension/extension.ts`: stores, IPC handlers, custom editor, tree views, panels,
  commands, watchers. **Host–webview protocol**: `src/extension/ipc/handlers.ts`
  (`registerHandler`, `sendToWebview`, `broadcastToAllWebviews`) ↔ `src/webview/utils/ipc.ts`
  (`invoke` / `send` / `on` over `acquireVsCodeApi`). Channels: `renderer:*` webview→host
  invokes, `main:*` host→webview pushes, feature prefixes (`sidebar:*`, `transient:*`) for the rest.
- **Native sidebar**: `src/extension/views/NativeSidebarViewProvider.ts` (the tree,
  `CollectionRoot`, `findCollectionConfig`) + `src/extension/commands/sidebar-commands.ts`.
  **Webview surfaces**: the custom editor `src/extension/editors/bruno-editor-provider.ts`
  (`*.bru` / `*.yml`) and the panels in `src/extension/panels/`; their HTML comes from
  `src/extension/webview/helper.ts`.
- **Files**: new extension code uses `vscode.workspace.fs` / `vscode.Uri` and
  `src/extension/utils/file.ts`, so it works on any URI scheme (remote, WSL, virtual workspaces).
  `src/extension/utils/filesystem.ts`, the watchers and the request runtime
  (`src/extension/ipc/network/`) are Node-bound by design (the list lives in
  `.claude/rules/cross-platform.md`). Watchers: `src/extension/app/*-watcher.ts` over `createFileSystemWatcher`.
- **Persistence**: `src/extension/store/*` on `ExtensionContext.globalState` and
  `globalStorageUri`, the electron-store replacement. Collections stay on disk as `.bru` / `.yml`,
  parsed and written by `@usebruno/filestore`.
- **Shared code**: `src/utils` and `src/bruno-types` (`@bruno-types`). A type or helper both sides
  use is defined once, there.
- **Webview**: React 19, Redux Toolkit **1.x**, react-redux **7**, styled-components **5**,
  Tailwind 3, CodeMirror **5**; rsbuild aliases (`components/`, `utils/`, …) and `@usebruno/*`
  shims in `src/webview/shims/`. Full map: `.claude/reference/architecture.md`.
- **Light screens**: `src/webview/screens/<screen>/`, one small bundle each
  (`rsbuild.screens.config.mjs` → `dist/screens/`), Tailwind only, nothing imported from the full
  app that reaches its store or components. The hosting panel (`src/extension/panels/global-environments-screen.ts`)
  holds the state and sends it whole.
- **`@usebruno/*` packages** pin each other at exact versions: bump the whole set together (CI
  fails on a nested copy in `package-lock.json`).

## Coding standards

Full list: `CODING_STANDARDS.md` (CodeRabbit reads it too, via `.coderabbit.yaml`). Worth holding:

- A `return` is preceded by a blank line when code precedes it; every `if` gets braces, never
  `if (x) return;`.
- Use the binding already in scope; no helper or label map for a one-liner. No refactors, renames
  or whitespace churn the task did not ask for; no `cloneDeep` in new code.
- React: import hooks by name (never `React.useX`), avoid `useEffect`, a unique `data-testid` per
  rendered item. Styling: a light screen is Tailwind only, on the VS Code theme palette; the full
  app keeps Tailwind for layout and the styled-components `theme` for colours.
- A rename, move or delete updates every doc, comment, JSDoc and `.coderabbit.yaml` line that
  named the old thing.

## Detailed rules & references

Path-scoped rules in `.claude/rules/` attach when you touch matching files: `extension-host.md`
(VS Code API lifecycles, prompts, tree view, protocol, contributions), `webview.md` (boundaries,
store, protocol, test ids), `screens.md` (light screens), `app-parity.md` (desktop-app behaviour, `@usebruno/*` reuse, shared
types), `cross-platform.md` (URI schemes, paths, CRLF, child processes), `testing.md` (Playwright
e2e: fixtures, combined tests, drivers vs assertions, VS Code pitfalls), `conventions.md`
(readability, comments, replacement and pre-submit hygiene).

Read on demand: `.claude/reference/architecture.md` (activation, surfaces, protocol, request
pipeline, stores, build). Skills: `/code-review`, `/write-e2e-test`. The narrative e2e guide is
`docs/playwright-testing-guide.md`.
