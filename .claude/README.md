# Claude Config

The [Claude Code](https://docs.claude.com/en/docs/claude-code) configuration for the Bruno VS Code
extension — project context, architecture notes, coding rules and the review / test skills tuned
while working on this repo. Claude picks it up automatically when launched from the repo root. It
follows the layout of the desktop app's `.claude/` (github.com/usebruno/bruno).

<!-- This README is a human maintainer guide. It is NOT a memory file and is never imported into
     Claude's always-loaded context — keep contributor/ownership guidance here, not in CLAUDE.md. -->

## What's inside

| Path | What it is | Loads |
|------|------------|-------|
| `CLAUDE.md` | Project overview — the native-components direction, commands, key architecture, coding standards, index of rules and references. | Every session (auto). |
| `rules/*.md` | Path-scoped guidance: `extension-host` (VS Code API lifecycles, prompts, tree view, protocol, contributions, host-owned state), `webview` (boundaries, store, protocol, test ids, migration direction), `app-parity` (desktop-app behaviour, `@usebruno/*` reuse, shared types), `cross-platform` (URI schemes, paths, CRLF, processes), `testing` (Playwright e2e quick reference), `conventions` (readability, comments, replacement and pre-submit hygiene). | When Claude touches files matching each rule's `paths:`. |
| `reference/architecture.md` | The extension map — layout, activation and surfaces, host–webview protocol, request pipeline, persistence, build and test tooling, dependency versions. | On demand only. |
| `skills/code-review/` | `/code-review` — reviews the current branch or PR via focused lenses in parallel, mirroring `.coderabbit.yaml`. | On invocation / when relevant. |
| `skills/write-e2e-test/` | `/write-e2e-test` — adds a flow to the area's combined Playwright test following the fixtures, page modules and rules. | On invocation / when relevant. |
| `settings.json` | Shared project settings, checked in. Denies `Read` on `**/dist/**` so Claude works from `src/`, not the bundles. | At startup, from the launch directory. |
| `settings.local.json` | Your machine-specific overrides (permission allow-lists). Gitignored — never committed. | At startup, if present. |

`worktrees/` holds Claude Code's temporary worktrees for sessions started in isolation; it is
gitignored here and should not be committed.

## Install

Open a Claude Code session in the repo root (`claude` in a terminal, or a desktop-app session on
this folder); nothing else is needed:

- **`.claude/CLAUDE.md`** loads every session — it is a first-class project-instruction location,
  so no root `CLAUDE.md` and no `@` import are needed.
- **Path-scoped rules** attach when Claude reads a matching file (`webview.md` on anything under
  `src/webview`, `testing.md` on `tests/e2e`).
- **`reference/architecture.md`** is *not* auto-loaded; Claude reads it on demand.
- **Skills** are discovered from `.claude/skills/` — type `/code-review` or `/write-e2e-test`.

## Everyday use

```bash
/code-review            # review the current branch against main before pushing
/write-e2e-test         # add a flow to the area's combined e2e test
```

Otherwise just work normally — Claude consults the rules on demand. Machine-specific overrides go
in `.claude/settings.local.json`, not in `settings.json`.

Related files outside this folder that say the same things to other readers, and must move with
these: `CODING_STANDARDS.md` (coding standards; the rules point to it), `.coderabbit.yaml`
(CodeRabbit's path instructions, which the `code-review` skill mirrors) and
`docs/playwright-testing-guide.md` (the long-form e2e guide `rules/testing.md` summarises).

---

## Maintaining this config

The goal is **high instruction adherence at the lowest always-loaded cost**: put each instruction
in the mechanism that loads it exactly when it is needed, and no sooner. Read the Claude Code docs
before structural changes:
[Write an effective CLAUDE.md](https://code.claude.com/docs/en/best-practices#write-an-effective-claude-md)
(the *"would removing this cause a mistake?"* test below is from it),
[Memory](https://code.claude.com/docs/en/memory) (CLAUDE.md loading + `.claude/rules/`) and
[Skills](https://code.claude.com/docs/en/skills).

### Where does a new instruction go?

| Mechanism | Lives in | Loads | Use it for |
|---|---|---|---|
| Project instructions | `.claude/CLAUDE.md` | Every session (full file) | Facts true in nearly every session and not inferable from code: the migration direction, non-obvious setup, global invariants, pointers to everything else. |
| Path-scoped rule | `.claude/rules/<topic>.md` with `paths:` | When Claude reads a matching file | A constraint or convention specific to one area (`src/extension`, `src/webview`, `tests/e2e`). One topic per file. |
| On-demand reference | `.claude/reference/<topic>.md` | Only when Claude `Read`s it | Long maps too big to auto-load. Point to it from CLAUDE.md or a rule. |
| Skill | `.claude/skills/<name>/SKILL.md` (+ support files) | On `/invoke` or when the description matches | A reusable multi-step *procedure* (review, add a test). Not a fact. |
| Settings / hooks | `.claude/settings.json` | Startup / lifecycle events | Shared permissions; deterministic enforcement. Advisory guidance is **not** a hook. |

### Budgets

- `CLAUDE.md`: target **≤ 120 lines**, hard cap 200. For every line ask *"would removing this cause
  Claude to make a recurring project-specific mistake?"* If not, cut or relocate it.
- Rules: one coherent topic each; if a rule grows a reference tail (maps, tables), move the tail
  to `reference/` and keep the invariants in the rule.
- Skills: keep `SKILL.md` focused (aim < 150 lines); descriptions **< ~200 chars**, leading with
  words a triggering request would contain.

### Add / retire a rule or skill

- **Add a rule**: a flat `rules/<topic>.md` with accurate `paths:` globs against real repo paths.
  Record only non-obvious conventions or constraints tooling doesn't enforce — and note that this
  repo has no ESLint or Prettier config, so the mechanical style in `CODING_STANDARDS.md` is read
  by hand.
- **Add a skill**: unique stable directory name; description states *what* + *when*; set
  `disable-model-invocation: true` for side-effectful workflows (publish, commit, release).
- **Retire**: delete the file and remove every pointer to it from `CLAUDE.md`, the other rules,
  the skills and this README.

### Keep it consistent

- **Detect duplication/conflicts**: `grep -rn "<claim>" .claude CODING_STANDARDS.md .coderabbit.yaml docs`
  before writing a fact; if two files state the same thing, keep it in one and point to it.
- **Verify against real code.** Every rule and example must reflect the actual repo — grep the
  source, don't assume. Rules are the source of truth; reviewer lenses and CLAUDE.md are thin
  pointers.
- **Don't hardcode volatile catalogs** (command lists, channel names, handler names, exact
  dependency versions). Describe the category and say where to read the current set.
- **The migration is work in progress.** Rules describe the direction (native components, light
  webviews, host-owned state, Redux shrinking, `retainContextWhenHidden` going) and what new code
  must not do; they do not call existing code wrong. When a milestone lands (a panel made native,
  a slice removed, a retained panel dropped), update the rules, `CLAUDE.md`, `.coderabbit.yaml`
  and `CODING_STANDARDS.md` in the same change.
- Team-wide requirements belong in these committed files, **not** only in Claude's auto memory
  (`~/.claude/projects/.../memory/`), which is machine-local and unshared.
- **`Read`-deny rules are for build output, not dependencies.** `settings.json` denies
  `Read(./**/dist/**)`; `node_modules/` is deliberately not denied — reading a dependency's source
  or `@types` is legitimate maintenance.

### Validate a change

- `git diff --check` (whitespace); confirm `settings.json` still parses as JSON.
- Every rule has `paths:` (an unscoped rule loads in *every* session):
  `grep -L "paths:" .claude/rules/*.md` should print nothing.
- Cross-references resolve (no pointer to a moved or renamed file):
  `grep -rn "\.md" .claude`.
- **Loading**: run `/memory` in a session to list what loaded; open a file under `src/webview`
  to confirm `webview.md` attaches.
- **Skill triggering**: phrase a request the skill should catch ("review my changes", "add an e2e
  step for X") and confirm it is offered; phrase a near-miss ("explain how requests are sent")
  and confirm it is *not* auto-invoked.

### When to revisit

Review this config after: Claude repeats the same project-specific mistake, a migration milestone
(see above), a repo restructuring (folders moved, build tooling changed), or a Claude Code release
that changes loading or skill behaviour. Treat config edits like code — review them in PRs.
