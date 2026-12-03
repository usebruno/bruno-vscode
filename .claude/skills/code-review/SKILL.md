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

1. **Get the diff.** Review only what changed — never untouched code. Pick the mode:
   - **Committed range** (default): `git diff main...HEAD`. Update the base first (`git fetch`
     and confirm the local `main` is current): a stale base inflates the diff with already-merged
     changes and wastes a full fan-out. Then resolve both ends to commit IDs once
     (`BASE=$(git merge-base main HEAD)`, `HEAD_SHA=$(git rev-parse HEAD)`) and give every
     reviewer `$BASE..$HEAD_SHA`, not the symbolic `main...HEAD`: each reviewer re-runs the diff
     scoped to its own globs, and the pinned IDs make them all see identical bytes even if a
     branch moves mid-review.
   - **Working tree** (when asked to review unstaged or staged work): capture the diff **once**
     to a scratch file and hand every reviewer that path, since the tree can shift mid-review.
     Pick the tracked-file diff from what was asked: `git diff --cached` for staged work,
     `git diff` for unstaged work, `git diff HEAD` for both (it nets the two, so a staged edit
     undone on disk drops out of it). Untracked files are never staged, so for unstaged or all
     work append them with `git diff --no-index`, which leaves the index (and whatever the user
     has staged) untouched; a staged-only review leaves that line out:
     ```bash
     { git diff HEAD; git ls-files --others --exclude-standard -z \
       | xargs -0 -I{} git diff --no-index -- /dev/null {}; } > "$SCRATCH/review.diff"
     ```
     Reviewers read this frozen diff for their globs plus the on-disk files for context.
2. **Enumerate changed files** — `git diff --name-only $BASE..$HEAD_SHA`, or in working-tree
   mode the snapshot's own diff command with `--name-only` plus, when untracked files are in it,
   `git ls-files --others --exclude-standard`, so a lens whose only change is a new file still
   runs. Skip a lens
   whose scope is untouched (no `src/webview/**` change → skip `webview.md`; no `tests/e2e/**`
   change → skip `e2e-tests.md`). Never skip the lenses scoped to all files, and never skip
   `app-parity.md` for a small diff — a one-file change is exactly the shape it catches.
3. **Fan out the reviewers in parallel.** In a *single message*, launch one `Agent`
   (subagent_type `Explore` or `general-purpose`) per in-scope reviewer. Give each this briefing:
   - The diff source — the pinned range (`$BASE..$HEAD_SHA`, the resolved IDs) or the snapshot path
     (`$SCRATCH/review.diff`) — and the file globs it owns (the reviewer file's "Scope" line).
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
