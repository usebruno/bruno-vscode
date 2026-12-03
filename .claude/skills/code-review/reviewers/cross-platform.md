# Cross-platform reviewer

**Scope:** all changed files (`**/*`).

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/cross-platform.md`** (read it) — the extension runs on
macOS, Windows and Linux and in remote setups where the workspace is not a local disk. Report
each violation with `file:line`, severity:

- **blocker** — anything that breaks a platform or a remote: a hardcoded `/` or `\` instead of
  `Uri.joinPath` / `path.join`; a hardcoded `/tmp`, `/home/`, `C:\Users\` or `~/`; `uri.fsPath`
  string handling or new `node:fs` (an `fs.rmSync`, `fs.existsSync`, ...) in `src/extension`
  outside the exempted files, which fails on a non-`file:` scheme (virtual workspaces such as
  GitHub Repositories, Live Share guests); platform-specific `child_process` or shell use without a fallback;
  Unix-only signals; permission bits Windows lacks.
- **suggestion** — portable-but-fragile patterns: case-sensitivity assumptions in path
  comparison (use `isInside` / `isSameDir`, which compare scheme, authority and whole path
  segments exactly), a `\n`-only split of file content (use
  `/\r\n|\r|\n/`), line endings normalised on write, `localhost` instead of the URL constants in
  tests; `fs.rmSync` on a directory without `maxRetries` where Node `fs` is allowed (the e2e
  fixtures, `utils/filesystem.ts`), since Windows holds files open and the call fails with
  `EPERM` / `EBUSY`.
