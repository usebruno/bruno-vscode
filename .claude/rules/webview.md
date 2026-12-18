---
paths:
  - "src/webview/**/*"
---

# Webview

The React webview is a port of the Bruno desktop app's UI running inside VS Code's webview sandbox.
It has no `vscode` module, no Node APIs and no filesystem; everything comes and goes through
`utils/ipc.ts` (`invoke` / `send` / `on` over `acquireVsCodeApi().postMessage`).

`src/webview/screens/` is the exception: this file describes the full app, and for a file under
`screens/` the rule is `.claude/rules/screens.md`.

## Direction (work in progress)

The extension is moving away from this heavy webview: native VS Code components where they fit,
light webviews elsewhere, with the host owning state (`.claude/CLAUDE.md`, *Direction*). The Redux
store is being reduced with a view to removing it. Existing Redux code is not a finding, but new
code must not deepen the dependency:

- New state goes in the host and reaches the webview as a `main:*` message, not in a new slice.
- New components take what they render as props or from a message rather than reading the store.
- New selectors, middleware or thunks need a reason the host cannot do the job.
- A webview must be able to rebuild its view from what the host sends when it is shown again, so
  nothing it needs lives only in its own memory (`retainContextWhenHidden` is going away).
- Flag anything that would make a later removal harder.

## Boundaries

- VS Code-specific behaviour lives in dedicated modules: `utils/ipc.ts`,
  `providers/App/useIpcEvents.ts` (the `main:*` listeners and `whenCollectionLoads`),
  `utils/transient-manager.ts`, `providers/ReduxStore/middlewares/vscode-dirty-state/`,
  `themes/vscode.ts` and the `@usebruno/*` shims in `shims/`. Components shared with the desktop
  app stay close to upstream so fixes can be ported both ways.
- Flag `fs`, `path`, `process` or `vscode` imports anywhere under `src/webview`.
- Imports use the rsbuild aliases (`components/`, `providers/`, `hooks/`, `utils/`, `themes/`,
  `assets/`, `selectors/`, `ui/`, `views/`), `@bruno-types`, and `@bruno-utils/…` for `src/utils`;
  the root `tsconfig.json` and `vitest.config.ts` carry the same aliases, so a new alias is added in
  all three.

## Protocol

- Messages from the host arrive on `main:*` channels and leave on `renderer:*` invokes or
  feature-prefixed sends (`transient:*`, `sidebar:*`). Payload types are the shared ones in
  `src/utils` and `src/bruno-types`; a local copy of a payload type or union is a finding.
- A listener that needs a collection in the store waits for it with `whenCollectionLoads` (built
  on `collectionExists`), not its own retry loop; narrow optional store fields such as `pathname`
  at that point, with a comment, rather than passing `?.` chains downstream.
- `utils/ipc.ts` queues events that arrive before React listeners register and replays them in
  order, so `main:collection-opened` is handled before `main:collection-tree-updated`; do not add a
  second buffer or a listener that assumes it registered first.

## Store

- Slices under `providers/ReduxStore/slices/` (`app`, `collections`, `global-environments`,
  `logs`, `notifications`, `tabs`, `workspaces`) and middleware under `middlewares/` (`autosave`,
  `debug`, `draft`, `tasks`, `vscode-dirty-state`); read the registration in
  `providers/ReduxStore/index.ts` for the live set. Redux Toolkit is **1.x**, react-redux **7**.
- Items are keyed by uid and `pathname`; transient items carry `isTransient` and a synthetic
  pathname under the collection, so every selector and middleware that iterates items handles them
  deliberately (skip or include).
- A thunk that ends in the host (`saveRequest` on a transient item) sends and resolves; it does not
  also apply the host's outcome locally.
- Reducers mutate the Immer draft like the surrounding code; no `cloneDeep` in new code.

## Size, memory and focus

- The webview keeps whole collections in its store and renders what it is given: an unbounded list
  rendered row by row holds every DOM node for the session. Large lists are virtualised or kept in
  the host, and a component must not subscribe to the whole collections array when it needs one
  item.
- VS Code focuses a webview after showing it, which closes any quick pick the host just opened.
  Components must not grab focus on mount or on visibility change beyond what the desktop app does;
  `autoFocus` is for inputs the user opened.

## React

`CODING_STANDARDS.md` React is the source: hooks imported by name (never `React.useX`),
`useEffect` only when derived state or a handler cannot do it, memoize only when it pays, a
component is controlled or uncontrolled. In the full app, Tailwind is for layout and the
styled-components `theme` prop for colours (a hardcoded colour breaks the other themes;
`themes/vscode.ts` maps VS Code's `--vscode-*` variables), and each component owns a directory
with its `index.tsx` and `StyledWrapper`. Under `screens/` it is Tailwind only: no
styled-components, no `StyledWrapper`.

## Test hooks

UI the e2e tests drive carries stable `data-testid` attributes; renaming or dropping one breaks
`tests/e2e/utils/page/locators.ts` and updates it in the same change. Every test id is unique on
the page: an element rendered in a loop or once per item carries the item's name or index in its id
(`environment-item-${env.name}`, `dotenv-file-${file.filename}`), never a bare id shared by its
siblings.

## Dead code and unit tests

- A helper, export or selector with no remaining callers goes in the same change that removed its
  last caller.
- Unit tests are vitest specs beside the code (`*.spec.ts`), run with `npm test`; `vscode` resolves
  to `src/__mocks__/vscode.ts`. Pure logic (`utils/transient-manager.ts`, shims) gets a spec; a
  React tree does not get a jsdom harness just to exist.
