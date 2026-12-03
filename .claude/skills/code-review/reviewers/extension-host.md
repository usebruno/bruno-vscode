# Extension host reviewer

**Scope:** `src/extension/**`.

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/extension-host.md`** (read it, and the *Direction*
section of `.claude/CLAUDE.md`). Report violations with `file:line`, severity:

- **blocker** — a `WebviewPanel` member read after disposal or inside `onDidDispose`; state
  written after an awaited prompt without re-checking that the item or panel is still the one the
  flow started on; keyed state (grace periods, saved sets) left behind on an exit path; a
  registration not pushed to `context.subscriptions`.
- **blocker** — a new `retainContextWhenHidden`, a new panel whose content exists only in the
  webview, or new state the host could own but a webview keeps: this is the migration's direction.
- **blocker** — a click or navigation path that writes to the working tree; a collection config
  resolved by deriving a file name from the format instead of `findCollectionConfig`; a listing or
  picker that ignores `CollectionRoot.ignore`.
- **suggestion** — new `node:fs` / `node:path` or `uri.fsPath` string handling outside
  `utils/filesystem.ts`, the watchers and `ipc/network/`; a `defaultUri` missing on a dialog; a
  command without its `package.json` entry or `when` clause, or a menu-only command not hidden
  from the palette (`menus.commandPalette` with `"when": "false"`); a new panel
  kind not registered with `stateManager` for the save shortcut; a prompt opened right after a
  panel is revealed (VS Code's deferred focus closes it).
- **suggestion** — a full `fire()` where `fire(element)` would do; a handler that refreshes the
  tree by hand; a `reveal` not awaited after the refresh it needs; a row whose `description`,
  `contextValue` or accessibility label the drivers rely on changed without the e2e locators.
- **suggestion** — a handler outside `ipc/<domain>.ts` or not registered from
  `registerIpcHandlers`; an unprefixed new channel; a payload type duplicated instead of taken
  from `src/utils` / `src/bruno-types`; a handler that trusts its arguments; a secret or token
  logged.
- **Not a finding:** the seven existing retained panels, or Node `fs` use in the files the rule
  exempts, when the change does not touch those lines.
