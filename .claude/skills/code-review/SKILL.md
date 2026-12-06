---
name: code-review
description: Review a bruno-vscode diff, PR or branch with parallel reviewers (correctness, host,
  webview, app parity, conventions, cross-platform, security, e2e). Mirrors the CodeRabbit review.
---

# Reviewing bruno-vscode code

This skill mirrors the automated CodeRabbit review (`.coderabbit.yaml`) so the same review can run
locally. Source-of-truth order: coding standards → `CODING_STANDARDS.md`; behaviour and
architecture → `.claude/rules/*` and `.claude/CLAUDE.md` (the native-components direction).
`.coderabbit.yaml` mirrors these for CI parity — read it for a path instruction not summarised
here, but the rules win if they ever disagree.

The review is **split into focused lenses that run in parallel**, so a large diff is covered
faster and each reviewer stays scoped to one concern. Each lens lives in its own file under
`reviewers/`. You (the orchestrator) dispatch the reviewers, then merge and report.

## How to review (orchestration)

1. **Fix what is reviewed before fanning out.** Review only what changed — never untouched code.
   The reviewers run in parallel and must all see the same input, so settle it once and hand
   them commit or tree IDs, never `main`, `HEAD` or the files on disk, which can move mid-review.
   - **Committed range** (default): the branch against the point where it left `main`. Make sure
     the local `main` is current first: a stale base pulls already-merged changes into the diff
     and wastes a full fan-out.
   - **Uncommitted work**: snapshot the staged and the working state without touching the user's
     index — what they have staged is theirs. When both are in scope, review them as two diffs,
     `HEAD` to staged and staged to working: one net diff hides a staged edit that an unstaged
     one reverts. If the snapshot fails, stop rather than review part of it.
2. **Enumerate changed files** from the same IDs, counting both paths of a moved file. Skip a lens
   whose scope is untouched (no `src/webview/**` change → skip `webview.md`; no `tests/e2e/**`
   change → skip `e2e-tests.md`). Never skip the lenses scoped to all files, and never skip
   `app-parity.md` for a small diff — a one-file change is exactly the shape it catches.
3. **Fan out the reviewers in parallel.** In a *single message*, launch one `Agent`
   (subagent_type `Explore` or `general-purpose`) per in-scope reviewer. Give each this briefing:
   - The IDs from step 1 (both diffs, labelled staged and unstaged, for all uncommitted work),
     that the surrounding code is read from the revision under review rather than from disk, and
     the file globs it owns (the reviewer file's "Scope" line).
   - "Read `.claude/skills/code-review/reviewers/_contract.md` for the shared persona and output
     contract, then `.claude/skills/code-review/reviewers/<file>` and any rule or source file it
     points to (`CODING_STANDARDS.md`, `.claude/rules/*.md`, `.claude/CLAUDE.md`), which hold
     the detailed checklist. Apply **only** that lens to the changed files in your scope, at the
     severities the reviewer specifies. Do not review outside your scope."
   Reviewers are read-only and independent; overlap between lenses is fine (you dedupe).
4. **Merge and report.** Collect every reviewer's findings and drop duplicates by failure
   mechanism, not location: when two lenses describe the same defect, keep one at the higher
   severity; when they find different defects at the same `file:line`, keep both. Regroup **by file**, each finding
   tagged by severity (blocker / suggestion / nit) with `file:line`. If the request carries a
   problem statement or acceptance criteria, reconcile its deliverables — docs, `.coderabbit.yaml`
   and `.claude` updates, a test per new branch, the specs that were run — against the diff and
   flag any that are absent. If nothing is wrong, say so briefly; don't manufacture nits.

## Reviewers

| Reviewer file | Lens | Scope |
|---|---|---|
| `reviewers/correctness.md` | Correctness & root cause | all source (excl. `tests/**`) |
| `reviewers/extension-host.md` | VS Code API lifecycles, protocol, contributions, host-owned state | `src/extension/**` |
| `reviewers/webview.md` | React, store, protocol, test ids, migration direction | `src/webview/**` |
| `reviewers/app-parity.md` | Desktop-app parity, `@usebruno/*` reuse, shared types, protocols and levels | `src/**` |
| `reviewers/conventions.md` | Coding standards & readability | all files |
| `reviewers/cross-platform.md` | URI schemes, paths, CRLF, processes | all files |
| `reviewers/security.md` | Secrets, script sandbox, handler inputs, paths | all source (excl. `tests/**`) |
| `reviewers/e2e-tests.md` | Playwright e2e tests | `tests/e2e/**` |

## Shared reviewer persona & output contract

Defined once in `reviewers/_contract.md`, the small file every reviewer reads. Keep the persona
and the `<blocker|suggestion|nit> | <file>:<line> | <finding>` shape there, not duplicated here.
