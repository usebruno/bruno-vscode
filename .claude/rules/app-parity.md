---
paths:
  - "src/**/*"
---

# Parity with the Bruno desktop app

The extension is Bruno inside VS Code, not a second product. Users move collections between the
two, and the same `.bru` / `.yml` files must mean the same thing in both.

- **Behaviour follows the app** (github.com/usebruno/bruno): naming, ordering (a new request's
  `seq` is the sibling count plus one), defaults, validation, what a save writes. Where the
  extension does something differently, it is deliberate and stated in the PR; a review asks
  whether a difference is deliberate before calling it a bug, and does not propose improvements
  that diverge from the app unless the change sets out to.
- **Reuse the `@usebruno/*` packages before writing logic**: `filestore` parses and writes the
  file formats, `converters` imports Postman, Insomnia, OpenAPI and WSDL, `common` interpolates,
  `js` runs scripts, `requests` builds requests, `lang` reads `.env` and Bru. Reimplementing one of
  these in `src/` is drift waiting to happen. The packages pin each other at exact versions and are
  bumped as a set (Dependabot's `usebruno` group; CI rejects nested copies).
- **The request pipeline is a port.** `src/extension/ipc/network/` mirrors the app's
  `bruno-electron/src/ipc/network` (`prepare-request`, `interpolate-vars`, `axios-instance`,
  `awsv4auth-helper`, OAuth2, gRPC and WebSocket handlers). A bug the app fixed there is fixed
  here too, by porting, not by a local patch of the symptom.
- **Ported components stay close to upstream.** `src/webview/components/*` came from
  `bruno-app`; VS Code-specific behaviour goes in the dedicated modules listed in
  `.claude/rules/webview.md`, so upstream fixes still apply.
- **Shared types live once**, in `src/utils` or `src/bruno-types`, and are imported by relative
  path or `@bruno-types` on both sides; a second copy of a payload, enum or union on either side is
  a finding.
- **Four protocols**: HTTP, GraphQL, gRPC, WebSocket. "HTTP only" is a legitimate scope; leaving
  it unstated is how a gap becomes a bug report.
- **Three levels plus `inherit`**: auth, headers, vars and scripts exist on collection, folder and
  request. A feature at one level needs a stated decision for the other two and for `inherit`.
