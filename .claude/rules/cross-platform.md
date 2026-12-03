---
paths:
  - "src/extension/**/*"
  - "src/utils/**/*"
  - "src/webview/**/*"
  - "scripts/**/*"
  - "package.json"
  - "tests/e2e/**/*"
---

# Cross-Platform Guidelines

The extension runs on macOS, Windows and Linux, and in VS Code remote setups (SSH, WSL,
containers, virtual workspaces) where the workspace is not on the local disk. Code touching files, paths,
processes or line endings must work in all of them.

## URIs before paths

- Extension code reaches files through `vscode.workspace.fs` and `vscode.Uri`, with the helpers in
  `src/extension/utils/file.ts`, so it works on any URI scheme. Flag new `node:fs` / `node:path`
  use or string handling of `uri.fsPath` in `src/extension`; the exceptions are
  `src/extension/utils/filesystem.ts`, the watchers (`src/extension/app/*-watcher.ts`) and the
  request runtime
  (`src/extension/ipc/network/`), which are Node-bound by design. `node:fs` and `node:path` are
  fine in tests and build scripts.
- Wherever paths are joined it is `Uri.joinPath()` or `path.join()`, never a hardcoded `/` or
  `\`. `path.sep`, `path.posix` and `path.win32` belong only where a platform-specific form is the
  point (`posixifyPath` for the app's forward-slash file references, the WSL helpers in
  `filesystem.ts`).
- Never assume a case-sensitive or case-insensitive filesystem. `isInside` and `isSameDir` compare
  scheme, authority and whole path segments exactly, case included; use them for containment and
  equality rather than a looser string comparison.
- Storage locations come from the API: `ExtensionContext.globalStorageUri` / `storageUri`,
  `os.tmpdir()`, `os.homedir()`. Flag hardcoded `/tmp`, `/home/`, `C:\Users\` or `~/`, and
  `HOME` / `USERPROFILE` handling that covers one platform.

## Line endings

Files authored on Windows use CRLF. Match and split with a CRLF-aware regex (`/\r\n|\r|\n/`),
never on `\n` alone, so a trailing `\r` does not leak into a parsed value and show up as a spurious
dirty state or diff. Do not normalise line endings on write unless the file format asks for it.

## Processes and signals

`child_process` and shell use must handle platform differences: `which` vs `where`, `/bin/sh` vs
`cmd.exe`, `spawn('npm')` needing `shell: true` on Windows, Unix-only signals such as `SIGKILL`,
and permission bits (`fs.chmod`, `fs.access`) Windows does not support. `fs.rmSync` with `force`
only hides `ENOENT`; Windows locks files, so directory removal takes `maxRetries` / `retryDelay`.

## Tests and scripts

- The e2e fixture downloads VS Code per platform (`tests/e2e/utils/vscode-executable.ts`) and
  builds every temp path with `os.tmpdir()` and `path.join`; a spec does the same for anything it
  creates (`tmpDir`), and never hardcodes an absolute path or a separator.
- Requests in tests use the URL constants in `tests/e2e/utils/urls.ts` (`127.0.0.1`, not
  `localhost`, which resolves differently per platform and IP stack). The exception is
  `GRPC_SERVER_URL`, which uses `localhost` to match the gRPC server's binding in
  `tests/e2e/server/grpc.ts`.
