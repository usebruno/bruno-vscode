# Webview reviewer

**Scope:** `src/webview/**`.

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/webview.md`** and **`CODING_STANDARDS.md` §React**
(read both). Report violations with `file:line`, severity:

- **blocker** — anything that deepens the webview's hold on state against the migration
  direction: a new slice or persisted store field for state the host could own, a new thunk or
  middleware doing a job the host can do, a component that reads the whole collections array for
  one item, or a view that cannot be rebuilt from what the host sends.
- **blocker** — `fs`, `path`, `process` or `vscode` imported under `src/webview`; a local copy of
  a payload type or union that exists in `src/utils` / `src/bruno-types`; a retry loop waiting
  for a collection instead of the existing loaded-collection helper in `useIpcEvents.ts`.
- **blocker** — a `useEffect` that could be derived state, a handler or a custom hook; a
  hardcoded colour instead of the styled-components `theme` prop (under `src/webview/screens`:
  a colour from outside the Tailwind palette, `.claude/rules/screens.md`); a namespaced hook
  (`React.useX`); a component mixing controlled and uncontrolled state; a hook after a
  conditional return.
- **suggestion** — a selector or middleware that iterates items without handling transient items
  (`isTransient`, synthetic `pathname`); a thunk that both sends to the host and applies the
  host's outcome locally; focus grabbed on mount or on visibility change; an unbounded list
  rendered row by row.
- **suggestion** — a `data-testid` renamed or dropped without updating
  `tests/e2e/utils/page/locators.ts`; a test id rendered in a loop without the item's name or
  index; a testable element without one; Tailwind used for colour; a helper or selector left
  without callers.
- **suggestion** — a VS Code-specific behaviour added to a component shared with the desktop
  app instead of the dedicated modules (`utils/ipc.ts`, `providers/App/useIpcEvents.ts`,
  `utils/transient-manager.ts`, `middlewares/vscode-dirty-state/`, `themes/vscode.ts`).
- **Not a finding:** existing Redux code the change does not touch.
