---
paths:
  - "tests/e2e/**/*"
  - "playwright.config.ts"
---

# Playwright E2E Quick Reference

> **Reference:** `docs/playwright-testing-guide.md` is the canonical, narrative guide (how the
> window is launched, fixtures, page modules, the combined-test shape, VS Code behaviours and
> debugging). This file is the terse, path-scoped checklist; where they disagree, trust the repo.

## Running

```bash
npm run build                                                     # tests load dist/
npm run test:e2e -- tests/e2e/sidebar/sidebar-actions.test.ts     # one spec
npm run test:e2e -- tests/e2e/export --workers=2 --reporter=line  # one area, checks timing
npm run typecheck                                                 # also type-checks tests/e2e
```

`--grep` filters test titles, not `test.step` titles, so it cannot isolate one step of a
combined test.

**Never run the whole suite locally**, and do not ask to: one VS Code window per worker and
fifty-odd specs tie up the machine, and CI does not run e2e either. Run the spec you touched and
the specs that share the driver or action you changed, and name them when handing over.
`npm run test:e2e:ui` / `:debug` take a spec path after `--`; OAuth2 specs start Keycloak
themselves through Docker (`ensureKeycloakUp`) and skip without it.

Config (`playwright.config.ts`): `testDir` `tests/e2e`, test timeout 120 s, expect timeout 15 s,
**one worker by default**, retries and the HTML reporter on CI only, trace on first retry, the
test server (`tests/e2e/server/index.ts`, `http://127.0.0.1:8081`) as `webServer`.

## Fixtures (`tests/e2e/utils/fixtures/index.ts`)

| Fixture | Scope | Purpose |
|---|---|---|
| `page` | test | A VS Code window launched for this test (fresh user data, empty extensions dir, temp workspace) |
| `workbench` | worker | One window shared by the tests in the worker; each must leave it as it found it |
| `tmpDir` | test | Temp folder, removed after the test; collections made here show as *opened* collections |
| `pageWithCollections` | test | `page` with the spec's `fixtures/collection(s)` copied to a temp dir and opened |
| `vscodeSettings` | option | Extra VS Code settings for a `page` window, via `test.use`; `workbench` ignores it |

The window always has `files.simpleDialog.enable` and custom dialog / menu style, so dialogs and
context menus are workbench DOM and can be driven. Native OS dialogs cannot.

## Shape: one window, one setup, many steps

- A new flow goes into its area's combined test (`tests/e2e/sidebar/sidebar-actions.test.ts`,
  `tests/e2e/collection/collection-lifecycle.test.ts`; the sidebar test is the reference for the
  step shape, the lifecycle test predates it) as a `test.step` built
  on that test's `createSetup` (`tests/e2e/e2e-helper.ts`) and `ctx` (`tests/e2e/context.ts`).
  A new spec is for a new area, or a flow that cannot share a window (another VS Code setting,
  another workspace shape, a long external dependency).
- `runSuites`, `sample-suite.ts` and the `suites/` folders are an older shape on its way out:
  never add to them, never document them. Specs marked `@deprecated` are kept as references and
  are not extended.
- Steps: a step that checks behaviour has a double-quoted `"Verify ..."` title; a step that only
  acts (`'Clone request-1'`, `'Open the settings tab'`) is named for the action. A comment
  stating the behaviour as the first line,
  assertions inside the step, `// Cleanup` at the end of a step that created something, and
  per-collection loops wrapped in a `${format.toUpperCase()} collection` step using the `format`
  already destructured. Enough steps for a readable report, not one per line. Steps in the test
  body that only group a `verify*` function (`'Collection functionalities'`, `'Export'`) are named
  for the area.

## Page modules (`tests/e2e/utils/page/`)

- `locators.ts` — `buildCommonLocators`, grouped by UI section; `actions.ts` — exported actions;
  `assertions.ts` — shared checks (`verifyRequestPane`, `sendRequestAndVerify`); `sidebar/index.ts` — the sidebar driver (`openBrunoSidebar(page)`);
  `prompts.ts` — the input box, quick pick and file dialog; `global-environments.ts` — the light screen's driver;
  `webviews.ts` — `activeEditor`, `getWebviewFrame`, IPC mocks. Read a module's `export`s for
  the current set before writing a helper.
- **No raw selectors in specs.** A new UI section gets a locator group or module linked into
  `buildCommonLocators`.
- **Assertions in specs, waits in drivers.** `expect` belongs in the spec, or in the shared checks
  of `assertions.ts`. Other code under `utils/page/` synchronises with `locator.waitFor`, `page.waitForFunction` or a bounded poll and
  does not assert; `expect(...).toPass()` there only as a retry around a flaky interaction such as
  a context menu. A driver does not validate the test's intent: it does what the extension allows
  and waits for the result.
- **Waits.** No `page.waitForTimeout`, no sleeps (the one exception: half a second between two
  writes to one store, `.claude/rules/extension-host.md`); every wait names the DOM change that proves the
  step is done. Every poll has a deadline and a reason in its error; `for (;;)` is not allowed. A
  `click`, `fill` or `boundingBox` inside a loop carries its own `timeout` so a vanished element
  fails the step instead of hanging to the test timeout.

## VS Code behaviours the drivers handle (new drivers must too)

- Tree rows are `role=treeitem` with accessible names `Collection <name>`, `Folder <name>`,
  `HTTP GET request <name>`; `aria-level` / `aria-expanded` / `aria-selected` /
  `aria-setsize` / `aria-posinset`. Only rows in view exist in the DOM: counts come from
  `aria-setsize`, and rows are paged into view (keyboard, not wheel) before they are read.
- The quick input is one reused widget, told apart by title, placeholder or value.
- The simple file dialog prefills its folder asynchronously and moves the listing when a path is
  typed: give it time to fill, and for a file wait for the file's row before pressing Enter.
- Context menus are driven by keyboard and retried; a repaint can close one.
- VS Code focuses a webview after showing it, which closes a quick pick: a shortcut that opens a
  prompt is sent only once the webview iframe holds focus after a tab switch.
- A light screen's webview is created anew when its tab is shown: take its locators again. An
  edit reaches the host a moment after it is typed; before hiding or closing the tab, wait for
  something the host answers.
- VS Code shows three notifications raised within 800 ms and drops the rest.
- Commands hidden from the palette (`menus.commandPalette` with `"when": "false"`) are run from
  their menu; Collapse All is run from the view title's overflow menu, where the user meets it.

## Parallel safety, data, hygiene

- Every test works at two workers: no shared temp folders, no fixed ports beyond the test
  server's, no dependence on another test's collections or window state.
- Fixture files live under the area's `fixtures/`; anything that cannot be committed (a zip) is
  built at run time. Requests target `TEST_SERVER_LOCAL_URL` first and the hosted testbench only
  for what the local server lacks, with a missing endpoint added to `tests/e2e/server`.
- No `test.only`, `page.pause()` or leftover debug logging; `test.skip` / `test.fixme` carry a
  reason. `node:fs` / `node:path` are fine here; temp paths come from `tmpDir` or `os.tmpdir()`.
- Debugging: read `test-results/<test>/error-context.md` (the accessibility snapshot at failure)
  before calling anything a flake; most flakes were a wait for the wrong sign. If `dist/` was
  not rebuilt, the test ran yesterday's extension.
