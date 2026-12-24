# Architecture & Dependencies (reference)

On-demand map of the extension: layout, activation, surfaces, the host–webview protocol, the
request pipeline, persistence, build and test tooling, dependency versions. This file is **not**
auto-loaded — read it before cross-cutting work. The invariants Claude must not break live in the
auto-attached rules (`.claude/rules/extension-host.md`, `webview.md`, `app-parity.md`,
`cross-platform.md`, `testing.md`); this file is the map.

## Layout

```
src/
  extension/            the extension host (bundled by esbuild into dist/extension.js)
    extension.ts        activate(): stores, IPC, custom editor, trees, panels, commands, watchers
    app/                collection-watcher.ts, workspace-watcher.ts, collections.ts (load/parse)
    commands/           main-commands.ts, tree-commands.ts (explorer tree), sidebar-commands.ts (native tree)
    editors/            bruno-editor-provider.ts (custom editor), dirty-state-manager.ts
    ipc/                handlers.ts (registry) + one file per domain; network/ is the request runtime
    panels/             runner, environment settings, global environments, export, preferences, transient request
    store/              preferences, cookies, oauth2, env-secrets, collection-security, opened/last-opened ...
    views/              NativeSidebarViewProvider.ts (+ drag and drop), WorkspaceCollectionsProvider.ts, LogsViewProvider.ts
    webview/            helper.ts (HTML for a webview), state-manager.ts (live webviews, broadcast)
    chat/               the tools the editor's chat calls: send an unsaved request and read the response, open a saved request, report the selected environments; and the Ask Copilot command
    mcp/                the Bruno MCP server (usebruno/bruno-mcp): which AI clients have it, providing it to the editor's chat, the setup prompt
    migration/          one-off migrations of old globalState keys
    utils/              file.ts (URI helpers), filesystem.ts (Node), collection.ts, parse.ts, import*.ts, reorder.ts ...
  webview/              the React app (bundled by rsbuild into dist/webview/)
    index.tsx, pages/   entry and ErrorBoundary
    components/ ui/ views/ hooks/ selectors/ themes/ i18n/ styles/
    providers/          App (useIpcEvents.ts), ReduxStore (slices/, middlewares/), Theme, Hotkeys, Toaster, PromptVariables
    utils/              ipc.ts (the VS Code API shim), transient-manager.ts, codemirror/, importers/, exporters/ ...
    shims/              browser builds of @usebruno/common utils, converters, graphql-docs
    screens/            light webview screens, apart from the app above (bundled by rsbuild, with
                        its own config, into dist/screens/<screen>.js + .css; see .claude/rules/screens.md)
  utils/                shared by both sides: collection.ts (formats, BrunoConfig, importer sniffing), url, curl, json
  bruno-types/          shared types (@bruno-types): common, requests, collection, app
  __mocks__/vscode.ts   the vscode module for vitest
media/                  icons, logo, method-icons.ttf (scripts/build-method-icons.mjs)
syntaxes/               Bru TextMate grammar; language-configuration.json
tests/e2e/              Playwright suite (see .claude/rules/testing.md)
```

## Activation and surfaces

`activationEvents`: a workspace containing `bruno.json`, `opencollection.yml` or
`opencollection.yaml`. `activate()` (guarded against double activation in dev) wires, in order:
the stores' `setExtensionContext`, cookies, the message broadcaster (`stateManager.broadcast`),
the IPC handlers (`registerIpcHandlers`), the OAuth2 URI handler, then the surfaces:

| Surface | Kind | Where |
|---|---|---|
| Request editor | custom editor `bruno.requestEditor` for `*.bru` / `*.yml` (`priority: option`), retained | `editors/bruno-editor-provider.ts` |
| Collections sidebar | native tree `bruno.nativeSidebarView` in the Bruno activity-bar container, with search, drag and drop, welcome content | `views/NativeSidebarViewProvider.ts`, `SidebarDragAndDropController.ts`, `commands/sidebar-commands.ts` |
| Bruno Collections (explorer) | tree `bruno.workspaceCollections` | `views/WorkspaceCollectionsProvider.ts`, `commands/tree-commands.ts` |
| Logs | webview view `bruno.logsView` in the panel area | `views/LogsViewProvider.ts`, `store/logs.ts` |
| Panels | `WebviewPanel`s: runner, environment settings, export, preferences, transient request | `panels/*.ts` |
| Light screens | `WebviewPanel`s that are not retained and are rebuilt from host state: global environments | `panels/global-environments-panel.ts`, `src/webview/screens/` |
| Status bar | preferences and global environments items | `extension.ts` (`setupPreferences`, `setupGlobalEnvironments`) |
| MCP server | `@usebruno/mcp` provided to the editor's chat (`mcpServerDefinitionProviders`), scoped to the sidebar's collections; `Bruno: Set Up Bruno MCP` | `mcp/setup.ts`, `mcp/server-provider.ts`, `mcp/clients.ts` |
| Chat tool | `bruno_send_request` (`languageModelTools`): a cURL command opens as an unsaved request, in a sidebar collection or in Scratch, and a saved request opens in its editor; the webview sends it (`main:trigger-send`, with the environment to use) and the response goes back to the model with secret values masked | `chat/tools/send-request.ts`, `chat/utils/secrets.ts`, `webview/host-requested-sends.ts`, `panels/transient-request-panel.ts` (`sendTransientRequest`), `editors/bruno-editor-provider.ts` (`sendRequestFromEditor`) |
| Chat tool | `bruno_open_request` (`languageModelTools`): after the user agrees in the chat, one or several requests of a sidebar collection open in the request editor | `chat/tools/open-request.ts` |
| Chat tool | `bruno_get_environments` (`languageModelTools`): the environment selected for each sidebar collection and the active global environment, names only, so an MCP run can name the same one | `chat/tools/environments.ts`, `chat/utils/environments.ts` |
| Chat tool | `bruno_show_collection` (`languageModelTools`): selects a collection in the sidebar, first adding one an agent created outside the workspace folders (after the user agrees in the chat) | `chat/tools/show-collection.ts` |
| Ask Copilot | `bruno.askCopilot` on a sidebar request row, the request editor's title and the palette: a quick pick of questions, then the editor's chat opens (`workbench.action.chat.open`) with the request file attached and the question left in the input | `chat/ask-copilot.ts` |

All the commands, menus (`editor/title`, `explorer/context`, `view/title`, `view/item/context`,
`commandPalette`) and keybindings are declared in `package.json`; read it for the live set.

## Host–webview protocol

- **Webview side** `src/webview/utils/ipc.ts`: `invoke(channel, ...args)` posts
  `{ type: 'invoke', channel, args, requestId }` through `acquireVsCodeApi().postMessage` and
  resolves on the matching `response`; `send` is fire-and-forget; `on(channel, cb)` subscribes to
  `event` messages. Events that arrive before listeners register are queued and replayed in order.
- **Host side** `src/extension/ipc/handlers.ts`: `registerHandler(channel, fn)` into a map;
  each webview owner (custom editor, panel) forwards `invoke` messages to `handleInvoke`, setting
  `currentWebview` around the call so `sendToWebview` answers the caller;
  `broadcastToAllWebviews` goes through `stateManager.broadcast` to every live webview.
- **Channels**: `renderer:*` invokes (plus the legacy unprefixed network channels
  `send-http-request`, `cancel-http-request`, ... mirroring the desktop app); `main:*` pushes
  (`main:collection-opened`, `main:collection-tree-updated`, `main:run-request-event`,
  `main:display-error`, ...); feature prefixes `sidebar:*` (open settings / runner / environments
  from the webview) and `transient:*`. Grep the channel string to trace a flow.
- **Payloads** are plain JSON; types in `src/utils` and `src/bruno-types`.

## Request pipeline (`src/extension/ipc/network/`)

A port of the desktop app's `bruno-electron/src/ipc/network`: `index.ts` handles
`send-http-request`, `prepare-request.ts` assembles the request (auth headers, body, form data,
file bodies), `interpolate-vars.ts` / `interpolate-string.ts` interpolate with
`@usebruno/common`, `axios-instance.ts` + `cert-utils.ts` build the client (TLS, proxy, certs),
`awsv4auth-helper.ts`, `oauth2-handlers.ts` and `authorize-user-in-system-browser.ts` cover auth,
`ws-event-handlers.ts` and `grpc-event-handlers.ts` the other transports. Scripts, vars, tests and
assertions run through `utils/script-runner.ts` on `@usebruno/js`. Runtime variables live in
`store/runtime-variables.ts` and are broadcast on `main:runtime-variables-update`. Cookies:
`store/cookies.ts` + `utils/cookies.ts` (tough-cookie).

## Collections, files, watchers

- A collection root is a directory holding `opencollection.yml`, `opencollection.yaml` or
  `bruno.json` (priority in that order, `findCollectionConfig`). `CollectionRoot` is the native
  sidebar's record: `uri`, `name`, `format`, `ignore`, `source` (`workspace` | `opened`),
  `available`. Opened collections persist in `store/opened-collections.ts` (`globalState`).
- Parsing and writing go through `@usebruno/filestore` (`utils/parse.ts`,
  `@usebruno/filestore`'s `stringify*`); `.bru` and `.yml` are the two formats
  (`CollectionFormat` in `src/utils/collection.ts`).
- `app/collection-watcher.ts` and `app/workspace-watcher.ts` use
  `vscode.workspace.createFileSystemWatcher` per collection (requests, environments, config,
  `.env`) and push `main:*` events to the webviews; the native sidebar keeps its own watcher and a
  300 ms trailing debounce before re-reading expanded folders.
- Import (`utils/import.ts`, `utils/import-zip.ts`) sniffs the source (`src/utils/collection.ts`:
  Postman, Insomnia, OpenAPI, WSDL, OpenCollection, Bruno) and converts with `@usebruno/converters`.

## Persistence

`src/extension/store/*` on `ExtensionContext.globalState` (preferences, global environments,
last-opened collections and workspaces, collection security, opened collections, UI state
snapshot, cookies, OAuth2, encrypted env secrets); scratch requests under `globalStorageUri`.
`migration/*` upgrades old keys. No SQLite, no electron-store.

## Build, run, test

- `esbuild.extension.mjs` bundles `src/extension/extension.ts` to `dist/extension.js` (CommonJS,
  `vscode` external, Node built-ins external, packages resolved from the local `node_modules`).
  `rsbuild.webview.config.mjs` builds `src/webview/index.tsx` to `dist/webview/` with React,
  styled-components, Sass and Node-polyfill plugins and the path aliases; `WebviewHelper` injects
  the emitted scripts in rsbuild's order (chunk dependency order). `rsbuild.screens.config.mjs`
  builds each light screen's `src/webview/screens/<screen>/index.tsx` to one
  `dist/screens/<screen>.js` and `.css`, with Tailwind from `tailwind.screens.config.mjs`.
- Typecheck: `npm run typecheck` runs `tsc` once per config, all `noEmit`. The root
  `tsconfig.json` holds the compiler options (strict flags with `strict` itself off, path aliases,
  which esbuild reads) and checks the shared `src/utils` and `src/bruno-types` and the tooling
  (vitest and Playwright configs, `src/__mocks__`) without DOM, keeping browser-only APIs out of
  shared code. `src/extension/tsconfig.json` (Node's ES2021 lib, no DOM) and
  `src/webview/tsconfig.json` (DOM, plus the `src/types` augmentations) extend it, as does
  `tests/e2e/tsconfig.json`; each side also checks the shared code it imports. There are no
  project references: one between configs would require the referenced config to emit
  declarations. Ambient declarations for untyped packages are in `src/types/modules.d.ts` and
  `src/types/usebruno.d.ts`.
- Debug: `.vscode/launch.json` → "Run Bruno Extension" (extension host with
  `--extensionDevelopmentPath`, source maps from `dist/`).
- Unit tests: vitest, `src/**/*.{spec,test}.ts`, Node environment, `vscode` aliased to
  `src/__mocks__/vscode.ts`. E2E: Playwright over CDP against a downloaded VS Code
  (`.claude/rules/testing.md`). CI (`.github/workflows/pr-checks.yml`): duplicate `@usebruno`
  check, `npm ci`, typecheck, unit tests, `npm run package`. No e2e in CI.

## Key dependencies (verify in `package.json` before assuming)

- VS Code engine `^1.82.0`, with `@types/vscode` pinned to the same minimum (`~1.82.0`) so an API
  newer than the oldest supported VS Code does not type-check; raising one means raising the other.
- `@usebruno/*` at exact versions (`common`, `converters`, `filestore`, `js`, `lang`, `requests`,
  `schema`, `vm2`), bumped together by Dependabot's `usebruno` group.
- Webview: react 19, `@reduxjs/toolkit ^1.8` (**v1**), `react-redux ^7`,
  `styled-components ^5`, `tailwindcss ^3`, `codemirror ^5.65` (**CodeMirror 5**),
  `@rsbuild/core ^1`. Host: `axios ^1`, `tough-cookie ^4`, `js-yaml ^4`, `adm-zip`.
- Tooling: `esbuild ^0.20`, `typescript ^7`, `vitest ^4`, `@playwright/test ^1.58`, `tsx`.
