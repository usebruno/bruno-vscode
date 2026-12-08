# Coding standards & readability reviewer

**Scope:** all changed files (`**/*`).

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/conventions.md`** (read it; it points to
`CODING_STANDARDS.md`, the code-guidelines source of truth). Report each violation with
`file:line`, severity:

- **suggestion** — readability problems: unclear or misleading names, unnecessary abstraction, a
  helper or label map where the binding in scope would do, single-line indirection, `?.` where the
  null case isn't handled right there, `cloneDeep` in new code, needless diff churn, or a missing
  comment on genuinely complex flow.
- **suggestion** — a breach of **Reuse before you write** or **Replacing code leaves nothing
  behind**, including a doc, comment, JSDoc, `.coderabbit.yaml` or `.claude` line that still names
  code the change renamed, moved or deleted; confirm what the new code actually renders or reads
  before calling a leftover dead. From **Before you call it done**, report only what the diff
  shows: a new branch with no test, or a changed payload shape whose assertions elsewhere weren't
  updated.
- **suggestion** — a `return` with code before it in the block and no blank line above; an `if`
  without braces or with its body on the same line. These two are not nits here: nothing enforces
  them.
- **nit** — other style deviations (indent, quotes, semicolons, arrow spacing, casing): there is
  no linter, so note them briefly against the surrounding file's style rather than dwelling.
