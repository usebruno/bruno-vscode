# Desktop-app parity reviewer

**Scope:** `src/**`.

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/app-parity.md`** (read it). This lens asks of every
changed file: **does the extension still behave like the Bruno desktop app, and did everything
that pairs with this change move with it?** Report with `file:line`, severity:

- **blocker** — behaviour that diverges from the desktop app (naming, `seq` numbering, defaults,
  what a save writes, how a format is parsed) without the PR stating the divergence as deliberate.
- **blocker** — a reimplementation in `src/` of logic the `@usebruno/*` packages provide
  (parsing, stringifying, converting, interpolating, running scripts), or a local patch in
  `src/extension/ipc/network/` of a bug the desktop app's pipeline fixes differently.
- **blocker** — a type, enum or union now defined on both sides of the host–webview boundary
  instead of once in `src/utils` / `src/bruno-types`.
- **suggestion** — an HTTP-only change on a path GraphQL, gRPC or WebSocket also flow through,
  with no stated scope; a feature at one of collection / folder / request with no decision for the
  other two and `inherit`; a `.bru` change without its `.yml` twin (or the reverse).
- **suggestion** — a VS Code-specific change made inside a component ported from `bruno-app`
  rather than the dedicated modules, making upstream fixes harder to port.
- **suggestion** — one `@usebruno/*` package bumped without the rest of the set.

**Not a finding:** a divergence the PR states and justifies, or one inherent to VS Code (native
dialogs, keybindings, the tree view instead of the app's sidebar). Never claim a divergence from
the app without being able to say what the app does.
