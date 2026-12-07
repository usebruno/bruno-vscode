---
paths:
  - "src/**/*"
  - "tests/**/*"
  - "scripts/**/*"
---

# Coding Conventions, Readability & Hygiene

`CODING_STANDARDS.md` is the source of truth for the coding standards — read it. This file is the
judgment layer over those standards: the calls a linter could not make, and, in this repo, the ones
no linter makes at all. Code and comments must read as a natural, permanent part of the project —
never as artifacts of the task or session that produced them.

## Style & formatting

Nothing enforces the mechanical style here: there is no ESLint or Prettier config and
`npm run lint` matches no files. So 2-space indent, single quotes (double for JSX/TSX attributes),
semicolons, no trailing commas, parentheses around arrow parameters, spacing around arrows and
no space before call parens are read by hand — match the
surrounding file, and note a deviation briefly rather than dwelling. Two rules are always worth
raising:

- A `return` is preceded by a blank line whenever any code comes before it in the same block.
- Every `if` gets braces with the body on its own line. No `if (check) return;`, no
  `if (check) doThing();` on one line.

## Readability

- **Descriptive names.** Functions and variables carry concise, descriptive names; an unclear or
  misleading name is worth raising even when the code is otherwise correct.
- **Reuse before you write.** Before adding a component, hook, helper or driver method, search for
  the one that already exists — by concept, not by the name you'd have picked — and read the
  nearest sibling solving the same shape of problem. Where the existing one is *almost* right,
  widen it rather than standing up a near-duplicate beside it. The `@usebruno/*` packages count as
  existing code (`.claude/rules/app-parity.md`).
- **Use the binding in scope.** When the value is already destructured or named a few lines up,
  use it; no helper, label map or lookup table for a one-liner.
- **Extraction & abstraction.** Extract when it genuinely improves readability or serves a clear,
  anticipated reuse; this is not gated on a number of call sites. Avoid only *unnecessary*
  abstraction: a generalised utility for a single site, options or config "for later", a one-line
  function that only forwards to another (inline it).
- **Optional chaining.** `?.` belongs only where the null case is handled right there (a fallback,
  early return, or guard). Elsewhere it hides whether a value can be null and works against
  TypeScript's guarantees; fix the type or narrow first.
- **Functional, but readable.** Obvious, linear pipelines over deep functional machinery.
- **No `cloneDeep` in new code**; copy the subtree being edited at the call site.

## Comments

- **No situational or prompt-driven comments.** Nothing references the change, the task or the
  moment: no `// added to fix ...`, `// as requested`, `// per review`. If the reason matters,
  state it as a timeless fact about the code.
- **No obvious comments.** Don't restate what the code says.
- **Comment the why, not the what**: non-obvious rationale, invariants, a workaround and the
  constraint forcing it (a VS Code behaviour, a desktop-app parity choice), units, a pointer to an
  issue.
- **No scaffolding or narration.** No `// ... existing code ...`, no TODO-for-me notes, no
  commented-out code.

## Beyond comments

- **Anything added needs a live consumer in the same change.** No options, parameters, payload
  fields or branches "for later"; if the consumer is a follow-up, leave it out.
- Match the surrounding code's style and naming so a change is indistinguishable from the
  existing codebase, not visibly bolted on.
- **Keep diffs minimal** — no unrelated reformatting, renames or whitespace churn. A drive-by
  cleanup worth doing belongs in its own commit.

## Replacing code leaves nothing behind

- **Follow what you replaced to every reference and remove it there**: the import whose last use
  just went, the prop nothing passes, the `StyledWrapper` rule for a class no longer rendered, the
  locator in `tests/e2e/utils/page/locators.ts` for a test id that changed.
- **Docs and comments are references too.** A rename, move or delete of a function, file, flag,
  command, test id, type or helper updates `docs/`, `README.md`, `.coderabbit.yaml`,
  `.claude/`, JSDoc, inline comments, `@deprecated` notes and code samples that named it. A
  comment that points at code that no longer exists is a finding on the change that removed it.
- **Reconcile the whole flow.** Reshaping a payload, a serialised field or a lookup key means
  walking to every consumer on the far side of the host–webview boundary.

## Before you call it done

- `npm run typecheck` (all three tsconfigs) and `npm run test` for the area you touched.
- For a UI or driver change, the targeted e2e spec(s) — never the whole suite — rebuilt from
  `dist/` first; name them in the hand-over.
- **Changed a return value or payload shape?** Other specs assert it too.
- **Walk the acceptance criteria against the diff one at a time.** A criterion that names two
  things ("requests and folders", "saved and repainted") is two checks; the one you were not
  looking at while coding is the one that slips.
