---
paths:
  - "src/extension/**/*"
---

# Extension Host

VS Code API code, the request runtime and the host side of the webview protocol. It outlives the UI
it drives, and it runs wherever VS Code runs a Node extension host: locally, or on the far machine
over SSH, WSL, a container or a tunnel (`extensionKind: ["workspace"]`, no `browser` entry), with
the workspace possibly a virtual filesystem. Read it with `.claude/rules/cross-platform.md` (URI
schemes, paths) and `.claude/rules/webview.md` (the other side of the protocol).

## The host owns state (the migration, in this scope)

- **A new screen is native first**: a tree view, quick pick, input box, VS Code dialog, status bar
  item, or a custom editor over a `TextDocument`. The native sidebar
  (`views/NativeSidebarViewProvider.ts` + `commands/sidebar-commands.ts`) is the reference.
- **Native UI is accessible**: a tree row and a status bar item carry `accessibilityInformation`,
  a quick pick or input box a title or placeholder.
- **Otherwise a light webview** (`src/webview/screens`, `.claude/rules/screens.md`): the host sends the
  data it renders, the webview posts user actions back, and the panel is created without
  `retainContextWhenHidden`. VS Code destroys the webview when its tab is hidden and loads it
  again when shown; each load posts `<screen>:ready` and the host answers with the whole state.
  `panels/global-environments-screen.ts` is the reference. Such a panel is not registered with
  `stateManager`, so the full app's broadcasts do not reach it.
- **Flag** a new `retainContextWhenHidden`, a new panel whose content exists only in the webview,
  and new state the host could hold but a webview keeps for itself. The six existing retained
  panels (`panels/*`, and the custom editor, whose option is set where `extension.ts` registers
  it) are work in progress, not a finding on
  code the change does not touch.

## Files and URIs

- New code reaches files through `vscode.workspace.fs` and `vscode.Uri` (`Uri.joinPath`,
  `uri.path`) and the helpers in `utils/file.ts` (`readText`, `writeText`, `doesItExist`,
  `isInside`, `isSameDir`, `basename`, `dirname`, `getNextSequenceNumber`). `uri.fsPath` is for
  handing a local path to a Node API that needs one, never for string handling. `utils/filesystem.ts`,
  the watchers (`app/*-watcher.ts`) and `ipc/network/` are the Node-bound exceptions (the list
  lives in `.claude/rules/cross-platform.md`).
  This discipline also keeps a future web extension host possible for everything outside the
  request runtime; a `browser` entry is a separate decision that needs a browser runtime first.
- A collection's config is `opencollection.yml`, `opencollection.yaml` or `bruno.json`: resolve it
  with `findCollectionConfig`, never by deriving a file name from the format. `CollectionRoot`
  already carries `uri`, `name`, `format` and `ignore`: pass it along instead of probing the disk
  again, and apply its `ignore` list wherever folders are listed or offered, pickers included.
- The extension's own writes come back as watcher events and cause a debounced repaint
  (`REFRESH_DEBOUNCE_MS`); sidebar commands never refresh the tree by hand, and a flow that reveals
  or selects after writing must tolerate the second repaint.
- Clicks that navigate never write to the working tree. Creating a missing config or settings file
  is a job for the explicit command, behind a flag the click path does not pass.
- Request `seq` follows the desktop app: the next number is the sibling count plus one.

## Lifecycles and prompts

- A `WebviewPanel`'s members (`webview`, `viewColumn`) throw once the panel is disposed: take
  references while it is alive, and never touch them in the `onDidDispose` handler.
- Quick picks, input boxes, dialogs and message buttons outlive the panel or item that opened them.
  After every awaited prompt, and again after the awaited work that follows it, re-check that the
  thing the flow started on still exists and is still the same one (for example
  `transientPanels.get(uid) === panel`) before writing files or recording state. A flow that resumes
  for a reopened or restored item under the same key must not mark the new one with the old one's
  outcome.
- Keyed state that outlives its panel (restore grace periods, saved-panel sets) is cleaned on every
  exit path; a reopen is given everything needed to rebuild the item, never assumed to be stored.
- Every registration goes into `context.subscriptions`; the activation-level disposable in
  `extension.ts` tears down the state manager, watchers and providers. Do not reach for `process`
  or module-level timers that outlive deactivation.

## Tree view

- `TreeItem.id` is stable across refreshes (the URI string) so expansion and selection survive.
  `treeView.reveal` is asynchronous and runs after the refresh it needs.
- `_onDidChangeTreeData.fire(element)` repaints one node; `fire()` re-reads every expanded node.
  Prefer the element when the changed file is known: the full re-read is what makes watcher
  updates on big collections slow.
- `accessibilityInformation`, `description` and `contextValue` are a row's contract with menus,
  screen readers and the e2e drivers (`Collection <name>`, `Folder <name>`,
  `HTTP GET request <name>`). A row whose icon cannot show a value (a custom HTTP method) shows it
  in `description`.
- Context keys the provider sets (`bruno.sidebar.*`) drive `when` clauses in `package.json`; read
  the provider's constants before adding another.

## Commands, menus, keybindings, dialogs

- A new command needs its `package.json` entry and its `when` clauses. A contributed command is in
  the palette by default; a `menus.commandPalette` entry only restricts that, and a menu-only
  command is hidden with `"when": "false"` there. The e2e tests run a hidden command from its
  menu.
- Keybindings scope on `activeCustomEditorId`, `activeWebviewPanelId` or
  `focusedView == bruno.nativeSidebarView && !inputFocus`. The save shortcut routes through
  `stateManager.lastActiveEditorWebview`, so a new panel kind registers itself there; a
  light screen has its own save command (`bruno.saveGlobalEnvironment`).
- `showOpenDialog` / `showSaveDialog` take a full `defaultUri`; a bare file name opens the dialog
  at the filesystem root.
- VS Code focuses a webview after showing it, which closes a quick pick the host just opened:
  open prompts before revealing a panel, or after the focus has settled.

## Host–webview protocol

- Handlers live in `ipc/<domain>.ts` as `registerHandler('renderer:<verb>', async (args) => …)`,
  registered from `registerIpcHandlers` in `extension.ts`; a handler file that is never called
  from there registers nothing. The legacy unprefixed network channels (`send-http-request`, …)
  mirror the desktop app; new channels take the `renderer:` prefix.
- `sendToWebview` answers the webview that made the current invoke: each webview owner (a panel,
  the custom editor) sets `currentWebview` before `handleInvoke` and clears it afterwards; the
  handler registry does not. The value is shared, so an invoke that overlaps can redirect a push
  made after an `await`, and a cleared value falls back to every webview.
  `broadcastToAllWebviews` is for global events such as
  collection changes. Pushes are `main:*`; feature-prefixed channels (`sidebar:*`, `transient:*`)
  carry the rest. Payload types are the shared ones in `src/utils` and `src/bruno-types`.
- A handler validates its own arguments: nothing filters channels or payloads before it. It throws
  on failure and the webview's `invoke` rejects; a user-facing error raised outside an invoke
  (collection load, script failure) is pushed on `main:display-error`.
- A listener that needs a collection in the webview store waits for it with the existing helper
  (`whenCollectionLoads`), never its own retry loop.

## Persistence

- Stores in `store/*` sit on `ExtensionContext.globalState` (set through each store's
  `setExtensionContext` at activation); scratch files go under `globalStorageUri`. Old keys are
  migrated in `migration/*`, so a renamed key needs a migration, not a silent reset.
- Preferences, global environments, cookies, OAuth2 and secrets each have a store module; read it
  before adding a key, and never log a value from one.
- The global environments store fires `onDidChange` on every write, and `activate` broadcasts
  `main:load-global-environments` from it. A new writer (a command, a panel) calls the
  store and does not broadcast by hand; a host surface that shows them listens to the same event.
  `globalState` is shared by the windows of a profile and raises no event, so the store re-reads
  it when the window regains focus (`watchOtherWindows`) and fires for a write made elsewhere.
- For about 200 ms after two writes in quick succession `globalState.get` can return the older
  one, and a write built on that read drops the newer. No store guards against it: an e2e test
  waits half a second between two writes to the same store.

## Tooling and assets

- Build-only libraries go in `devDependencies` (`opentype.js` for `scripts/build-method-icons.mjs`
  is the precedent). Assets (icons, fonts, images) live in `media/`; `package.json`
  contributions and `extensionUri` joins point there.
- The extension bundle is esbuild (`esbuild.extension.mjs`) with `vscode` external and Node
  built-ins left to the runtime; a new native or platform-specific dependency must survive that
  bundling and the `.vsix` packaging (`npm run package`).
