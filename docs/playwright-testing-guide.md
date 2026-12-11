# Playwright Testing Guide for the Bruno VS Code Extension

How the end-to-end tests work, how to run the ones you need, how to write new ones, and the VS Code behaviours that make these tests different from testing a web page.

## Table of contents

- [Overview](#overview)
- [Prerequisites](#prerequisites)
- [Running tests](#running-tests)
- [Directory structure](#directory-structure)
- [Writing a test](#writing-a-test)
- [Fixtures](#fixtures)
- [Page modules: locators, actions, drivers](#page-modules-locators-actions-drivers)
- [Rules](#rules)
- [VS Code specifics](#vs-code-specifics)
- [Test data](#test-data)
- [Debugging a failure](#debugging-a-failure)
- [Configuration](#configuration)

## Overview

The e2e tests run the extension inside a real VS Code. The fixture downloads the pinned VS Code build into `.vscode-test/` (version in `tests/e2e/utils/vscode-executable.ts`), launches it with `--extensionDevelopmentPath` pointing at this repo, so the extension under test is whatever `dist/` holds, and connects Playwright to the window over the Chrome DevTools Protocol. From there a test drives the workbench DOM like any page: the sidebar tree, quick picks, dialogs and context menus are VS Code's own DOM, and the request editor and other panels are webviews reached through their iframes.

The `workbench` fixture gives each worker one VS Code window; the `page` fixture launches one per test. Every window has a fresh user data folder, a fresh empty extensions folder (so only Bruno runs), and a temporary workspace.

A test server (`tests/e2e/server/index.ts`) starts with the run and serves the endpoints requests point at: `http://127.0.0.1:8081` for HTTP and WebSocket, a gRPC server on the next port, digest and OAuth2 helpers. The OAuth2 suites also need Keycloak: they start it themselves through Docker (`ensureKeycloakUp`) and skip when that fails. The global teardown stops a container the specs started; one started by hand with `npm run test:keycloak:up` is left running.

## Prerequisites

- Node 22 and `npm ci`.
- A built extension: `npm run build`, or `node esbuild.extension.mjs` for the extension host and `npm run build:webview` for the webview and the light screens. The tests load `dist/`, so rebuild after every change to `src/` or the tests run yesterday's code.
- Docker, only for the OAuth2 tests.
- OpenSSL on `PATH`: the test server generates the client-certificate (mTLS) certificates with `openssl` when it starts, so without it every run fails with `Error: spawnSync openssl ENOENT`. macOS and most Linux distributions ship it. On Windows, Git for Windows includes one; check with `Test-Path "C:\Program Files\Git\usr\bin\openssl.exe"` and, if it returns `True`, add the folder for the session with `$env:Path = "C:\Program Files\Git\usr\bin;$env:Path"` (or permanently under **Edit environment variables for your account** → **Path**), then confirm with `openssl version`. Otherwise install OpenSSL and add the folder holding `openssl.exe` to `PATH`.
- Nothing else: the VS Code download and the test server are handled by the run.

## Running tests

```bash
npm run test:e2e -- tests/e2e/sidebar/sidebar-actions.test.ts
```

```bash
npm run test:e2e -- tests/e2e/sidebar --workers=2 --reporter=line
```

Useful commands and options:

- `--grep "<text>"` runs the tests whose title matches. It filters test titles, not `test.step` titles, so it cannot isolate one step of a combined test.
- `--reporter=line` keeps the output short; the default `list` reporter is fine for one spec.
- `npm run test:e2e:ui` opens Playwright's UI mode and `npm run test:e2e:debug` pauses at the first step with the inspector; pass a spec path after `--` to limit either to it.
- `--trace on` records a trace for every test; the config records one only on the first retry, and retries only on CI.
- `VSCODE_PATH=/path/to/Code` runs against another VS Code build; `CURSOR_PATH` does the same for Cursor (`npm run test:e2e:cursor`). Both forms, and the `test:e2e:cursor` script, are macOS/Linux shell syntax; in PowerShell set `$env:VSCODE_PATH = "..."` before `npm run test:e2e`.
- `npm run test:server` starts the test server on its own when you want to hit it by hand.

## Directory structure

```
tests/e2e/
  utils/
    fixtures/index.ts      the `test` fixture: launches VS Code, gives page, workbench, tmpDir, pageWithCollections
    fixtures/*.proto       gRPC service definitions the gRPC tests load
    vscode-executable.ts   pinned VS Code version and download
    urls.ts                TEST_SERVER_LOCAL_URL, TEST_SERVER_REMOTE_URL, GRPC_SERVER_URL, WS_SERVER_URL
    page/
      locators.ts          buildCommonLocators: one builder, grouped by UI section
      actions.ts           exported actions: create, open, send, save, import, export, ...
      assertions.ts        verifyRequestPane, verifyResponsePane, sendRequestAndVerify
      webviews.ts          activeEditor, getWebviewFrame, getWebviewByTitle, IPC mocks
      sidebar/index.ts     the sidebar driver: locators and actions for the tree
      prompts.ts           VS Code's input box, quick pick and simple file dialog
      global-environments.ts  the Global Environments screen driver
      oauth2-actions.ts
  e2e-helper.ts            Workspace config types and createSetup
  context.ts               Context: the collections a setup created, by name
  global-setup.ts          downloads VS Code once before the workers start
  global-teardown.ts       stops Keycloak after the run
  tsconfig.json            the tests' own TypeScript config (Node target)
  server/                  the test server: HTTP, WebSocket, gRPC, and auth helpers under server/auth
  <area>/                  tests by area: sidebar, collection, folder, request, response, auth, export, import, grpc, ...
  <area>/fixtures/         collections and files a test imports or opens
  specs/                   a few flows not yet grouped under an area
```

Spec files end in `.spec.ts` or `.test.ts`; both are collected. Folders under `tests/e2e` group by feature area.

## Writing a test

### One window, one setup, many steps

A test is a single `test` that covers a whole area, as `tests/e2e/sidebar/sidebar-actions.test.ts` and `tests/e2e/collection/collection-lifecycle.test.ts` do. That is the pattern to follow, and the sidebar test is the reference for the step shape below (the lifecycle test predates it); `runSuites` and the `suites/` folders still in the tree are an older shape on its way out, so no new test uses them. Launching VS Code is the expensive part of every test, so flows that can share a window and a workspace are clubbed into one test rather than spread over specs that each open the extension again. The older one-flow specs those two tests replaced are kept only as deprecated references, each with a comment pointing at the step that now covers it.

The standard those tests set:

- **One `createSetup` builds the workspace**, through the UI, from a declarative config: collections with their format, folders, requests, settings, auth and environments. It returns `{ sidebar, ctx }`: the sidebar driver and a `Context` that knows every collection it created, by name, with its location and format. Nothing is created by hand that `createSetup` can describe.
- **One function per concern**, `verifyCollections`, `verifyFolderFunctionalities`, `verifyReorder`, `verifyExport`, each taking what it needs, mostly `(page, setup)`, and reading the rest from `ctx`; the ones that build a workspace (`verifyCollections`, `verifyImports`) take a location instead. The test body is the list of steps, one line each:

```typescript
test('Sidebar actions: welcome view, collections, folders, requests, ...', async ({ workbench, tmpDir }) => {
  await test.step('Welcome view', () => verifyWelcomeView(workbench));

  const setup = await test.step('Collections rendered', () => verifyCollections(workbench, tmpDir));
  await test.step('Collection functionalities', () => verifyCollectionFunctionalities(workbench, setup));
  await test.step('Folder functionalities', () => verifyFolderFunctionalities(workbench, setup));
  // ...
  await test.step('Remove', () => verifyRemove(workbench, setup));
  // Imports bring collections of their own, so they come once the workspace's are gone.
  await test.step('Import', () => verifyImports(workbench, tmpDir));
});
```

- **Steps inside each function** carry a double-quoted `"Verify ..."` title when they check behaviour (`"Verify renaming"`) and the action's name when they only act (`'Clone request-1'`), open with a comment stating the behaviour, hold their own assertions, and end with a `// Cleanup ...` that removes what the step made, so every step starts from the workspace the setup built.
- **Work repeated per collection** loops over `ctx.collections` and wraps each iteration in a step named for what varies, `${format.toUpperCase()} collection`, using the `format` the loop already destructured.
- **Contexts stay separate.** A step that needs collections of its own, like the imports, runs after the workspace's collections are removed, with its own `createSetup` and `ctx`, rather than mixing two contexts in one tree.
- **Order follows the user's day**: see the collections, work with them, reorder, export, remove, import; later steps rely on the state earlier steps leave, which is why each cleans up.

Write a new flow as a step in the existing combined test for its area when one exists. Start a new combined test only for a new area, and a one-flow spec only when the flow cannot share a window: a different VS Code setting, a different workspace shape, or a long-running external dependency.

## Fixtures

From `tests/e2e/utils/fixtures`:

| Fixture | Scope | What it gives |
|---|---|---|
| `page` | test | A VS Code window, launched for this test and closed after it. |
| `workbench` | worker | A VS Code window shared by every test in the worker, so tests in one file reuse it; each must leave the window as it found it. |
| `tmpDir` | test | A temporary folder, removed after the test. Collections created in it are outside the workspace, so the sidebar lists them as opened collections that can be removed again. |
| `pageWithCollections` | test | `page` with the spec's `fixtures/collection` or `fixtures/collections` folder copied to a temp dir and opened in the sidebar. |
| `context` | test | The Playwright browser context behind `page`. |
| `vscodeSettings` | option | Extra VS Code settings for a `page` window, set with `test.use`. `workbench` launches with fixed settings and ignores it. |

The window always has `files.simpleDialog.enable`, `window.dialogStyle: custom` and `window.menuStyle: custom`, so file dialogs, dialogs and menus are rendered inside the workbench DOM and can be driven. Native OS dialogs cannot.

## Page modules: locators, actions, drivers

Specs never hold raw selectors. Three layers do:

- **Locators** live in `buildCommonLocators` (`tests/e2e/utils/page/locators.ts`), grouped by section: `workbench`, `requestUrl`, `auth`, `body`, `grpc`, `timeline`, and so on. Given the sidebar driver it also exposes `sidebar`. A new section is a new group, or a new file whose builder is linked into `buildCommonLocators`, never inline selectors in a spec.
- **Actions** in `actions.ts` do a thing and wait for its result: `createCollectionV2`, `importCollection`, `sendRequest`, `saveTransientRequest`, `exportPostmanCollection`. Most sidebar actions are thin wrappers over the driver.
- **Shared checks** in `assertions.ts` (`verifyRequestPane`, `verifyResponsePane`, `sendRequestAndVerify`) hold the `expect`s several specs would otherwise repeat; it is the one page module that asserts.
- **The sidebar driver** (`tests/e2e/utils/page/sidebar/index.ts`) is a page object for the tree: row locators by accessible name, expand and collapse, context menu entries, the import review, file dialogs, the save-request picker, drag and drop, Collapse All. `openBrunoSidebar(page)` returns it. Webviews are reached through `activeEditor(page)` and `getWebviewFrame` in `webviews.ts`.
- **The Global Environments driver** (`tests/e2e/utils/page/global-environments.ts`) drives the light screen and the native prompts it opens, and keeps two store writes half a second apart. The screen's webview is created anew each time its tab is shown, so its locators are taken again after `open()`.

A driver method may be permissive: it must not stop a tester from doing something the extension allows, even if the result is odd. What it must do is wait for the UI to settle before returning, so the next step and the spec's assertion see a stable state.

## Rules

- **Assertions stay in specs.** `expect` is the pass/fail decision and belongs where the test's intent is visible, or in the shared checks of `assertions.ts`. Drivers and actions synchronise with `locator.waitFor`, `page.waitForFunction` and polls; they do not assert. The one accepted use of `expect(...).toPass()` inside a driver is as a retry loop around a flaky UI interaction such as a context menu that a repaint closes.
- **Every wait has a sign.** Do not sleep. Find the DOM change that proves the step is done: the row that appears, the attribute that flips, the dialog that hides, the `aria-setsize` that changes. Timeouts are generous (10 to 20 seconds) because VS Code can be slow under load, but the wait ends as soon as the sign shows.
- **No `for (;;)` loops.** A poll has a deadline and a reason in its error message.
- **Drivers are not the place for the test's business.** They know rows, menus and dialogs; they do not know what a "collection with two requests" should look like.
- **Unique test ids.** UI the tests drive carries `data-testid` attributes, unique on the page. Anything rendered in a loop carries the item's name or index in its id. Dropping or renaming one updates `locators.ts` in the same change.
- **Club what can share a window.** A VS Code launch costs seconds and hundreds of megabytes; a new flow goes into its area's combined test as a step, built on that test's `createSetup`, before it gets a spec of its own.
- **Targeted runs.** Run the spec you touched and the specs that share the code you changed. Say which ones ran when you hand the change over.
- **Flakes are bugs in the driver until proven otherwise.** When a step fails once and passes on rerun, read the saved error context before calling it a flake: most "flakes" in this suite were a wait for the wrong sign, and each one fixed stayed fixed.

## VS Code specifics

These are the behaviours that cost the most time to learn. Drivers already handle them; new drivers must too.

**The tree.** Rows are `role="treeitem"` with an accessible name: `Collection <name>`, `Folder <name>`, `HTTP GET request <name>` (two words before "request" for HTTP, one for GraphQL, gRPC and WebSocket). `aria-level` gives depth, `aria-expanded` the state, `aria-selected` the selection, and `aria-setsize` and `aria-posinset` the size and position within the parent. Only rows in view are rendered: a row below the viewport does not exist in the DOM, so counting rows or diffing names across a refresh is unreliable; use `aria-setsize` for counts and reveal or page rows into view before reading them. Click the twistie (`.monaco-tl-twistie`) to expand; clicking a collection or folder label opens its settings, and clicking a request label opens the request. Synthetic wheel events do not scroll the tree; keyboard paging with the tree focused does.

**Quick input.** One widget serves every prompt, reused across them. Tell the next prompt apart by its title, placeholder or value, never by "the box is visible". Pick items by text; wait for the item to exist before clicking it.

**The simple file dialog.** It fills in its starting folder, ending in a separator, a moment after opening; text typed before that is taken as relative to it, so wait for the prefill. Typing a path moves the listing to that path's folder on its own time, and an Enter that arrives before the move is done only completes the move and leaves the dialog open. For a file, wait for the file's row in the listing before Enter; for a directory, the trailing separator accepts it.

**Context menus.** Entries are reached by keyboard: open, move focus to the entry, Enter. A repaint can close a menu mid-way, so the driver retries the whole open-focus-enter sequence.

**Commands.** A contributed command is in the palette unless a `menus.commandPalette` entry hides it (`"when": "false"`); a hidden command is run from its menu. Drivers run a command the way the user meets it: Collapse All, for one, from the view title's overflow menu.

**Webviews.** A panel is two nested iframes; `getWebviewFrame` finds the right one by a marker element and `activeEditor` gives the active editor's frame. VS Code focuses a webview a moment after showing it, and that late focus closes any quick pick the host just opened: after switching to a webview tab, wait until the iframe holds focus before sending a shortcut that opens a prompt. The webview's own content never grabs focus beyond what the app does.

**Clicks that write.** Some tree clicks open settings and may create a file. Specs that assert on the working tree must account for what a click creates.

**Notifications.** Message notifications stay until dismissed; progress notifications close from code when their work ends. A wait for a progress notification waits for it to go, not to appear. VS Code shows three notifications raised within 800 ms and drops the rest, so a quick action whose notification is asserted first waits for the earlier ones to go.

## Test data

- Fixture files live beside the spec in `fixtures/`: Postman, Insomnia, OpenAPI, WSDL, OpenCollection and Bruno exports, and ready-made collections. Build what cannot be committed at run time, such as a zip from a fixture folder.
- `pageWithCollections` opens `fixtures/collection` or every folder under `fixtures/collections`.
- Collections a test creates go in `tmpDir`, outside the workspace, so they appear as opened collections and `removeCollection` takes them out again. Clean up inside the step that created the thing, so the next step starts from the known state.
- Requests point at one of the two servers in `tests/e2e/utils/urls.ts`: `TEST_SERVER_LOCAL_URL`, the test server in `tests/e2e/server/index.ts`, which lists its own endpoints and is the first choice; or `TEST_SERVER_REMOTE_URL`, the hosted testbench, for behaviour the local server does not provide. A missing endpoint is added to the local server before a test reaches outside.

## Debugging a failure

1. Read the error and its call log. Playwright says which locator it waited for and how long.
2. Open `test-results/<test>/error-context.md`: an accessibility snapshot of the window at the failure. It shows which prompt was open, what the tree rendered, where focus was. Most failures in this suite were diagnosed from this file alone.
3. `e2e-screenshots/<test>/<timestamp>.png` holds a final-state screenshot where a test calls `takeScreenshot` at its end, as the lifecycle test does in its last step.
4. Rerun the one spec with `--trace on`, open the trace with `npx playwright show-trace`, and step through the actions.
5. If the extension misbehaves rather than the test, add a log in `src/extension`, rebuild `dist/`, and read `[vscode]` lines in the run's output: the fixture forwards the window's stderr errors.
6. Confirm a fix with the spec alone, then with its folder at two workers: timing differs, and the second run catches waits that only hold when the machine is idle.

Common causes, in the order to check them: the wait has the wrong sign; a prompt was told apart by the wrong attribute; a row was out of view and not rendered; the file dialog's prefill or listing move was not awaited; focus moved after a tab switch; `dist/` was not rebuilt.

## Configuration

`playwright.config.ts`: `testDir` is `tests/e2e`; test timeout 120 seconds (`test.slow()` triples it for the long sidebar test); expect timeout 15 seconds; one worker; retries and the HTML reporter on CI only; trace on first retry; the test server as `webServer`, reused if already running (off CI only).

`tests/e2e/tsconfig.json` type-checks the tests separately from the extension.
