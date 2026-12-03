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

1. **Freeze what is reviewed as a pair of Git object IDs, `FROM` and `TO`.** Review only what
   changed — never untouched code. Every mode below ends in such a pair, and everything a
   reviewer reads comes from it: the diff (`git diff "$FROM" "$TO" -- <globs>`), the changed paths
   (`git diff --name-only "$FROM" "$TO"`) and the code around a change (`git show "${TO}:<path>"`,
   `git grep <pattern> "$TO"`). Never the working tree: it can change mid-review, and it can hold
   edits that are not part of what is reviewed. Object IDs never change, so every reviewer sees
   the same bytes. (Write `"${TO}:<path>"` with braces: zsh reads `$TO:h…` as a modifier.)
   - **Committed range** (default). Update the base first (`git fetch` and confirm the local
     `main` is current): a stale base inflates the diff with already-merged changes and wastes a
     full fan-out. Then `FROM=$(git merge-base main HEAD)` and `TO=$(git rev-parse HEAD)`: the
     same range as `main...HEAD`, pinned.
   - **Uncommitted work.** Build trees of the staged and the working state from a throwaway copy
     of the index, so the real index (and whatever the user has staged) is never touched:
     ```bash
     TMP_INDEX=$(mktemp) && cp "$(git rev-parse --git-path index)" "$TMP_INDEX"
     HEAD_SHA=$(git rev-parse HEAD)
     STAGED=$(GIT_INDEX_FILE="$TMP_INDEX" git write-tree)  # what a commit now would contain
     GIT_INDEX_FILE="$TMP_INDEX" git add -A                  # + unstaged and untracked, minus ignored
     WORK=$(GIT_INDEX_FILE="$TMP_INDEX" git write-tree)
     rm -f "$TMP_INDEX"
     ```
     Staged work is `FROM=$HEAD_SHA TO=$STAGED`; unstaged work, untracked files included, is
     `FROM=$STAGED TO=$WORK`. A review of all uncommitted work is both pairs, reviewed and
     reported separately: a single `HEAD`-to-`WORK` diff would hide a staged edit that an
     unstaged one reverses.
2. **Enumerate changed files** — `git diff --name-only "$FROM" "$TO"` for each pair. Skip a lens
   whose scope is untouched (no `src/webview/**` change → skip `webview.md`; no `tests/e2e/**`
   change → skip `e2e-tests.md`). Never skip the lenses scoped to all files, and never skip
   `app-parity.md` for a small diff — a one-file change is exactly the shape it catches.
3. **Fan out the reviewers in parallel.** In a *single message*, launch one `Agent`
   (subagent_type `Explore` or `general-purpose`) per in-scope reviewer. Give each this briefing:
   - The resolved `FROM` and `TO` IDs (both pairs, labelled staged and unstaged, for a review of
     all uncommitted work), the rule that the diff, the paths and the surrounding code all come
     from those IDs and not from the working tree, and the file globs it owns (the reviewer
     file's "Scope" line).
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
