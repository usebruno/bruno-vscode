---
name: write-e2e-test
description: Write or extend a Playwright e2e test for the Bruno VS Code extension. Use when
  adding or modifying tests under tests/e2e, adding a flow to a combined test, or reproducing a
  bug as an e2e step.
---

# Writing a bruno-vscode e2e test

Read `.claude/rules/testing.md` first (fixtures, page modules, the rules) and
`docs/playwright-testing-guide.md` for the walkthrough. Where either disagrees with the repo,
trust the repo. The tests drive a real VS Code window over CDP with the extension loaded from
`dist/`, so **build before running** (`npm run build`).

## Where the test goes

1. **Find the area's combined test** — `tests/e2e/sidebar/sidebar-actions.test.ts` for the
   sidebar and anything reached from it, `tests/e2e/collection/collection-lifecycle.test.ts` for
   collection settings, requests, runner and export,
   `tests/e2e/environments/global-environments/global-environments.test.ts` for the Global
   Environments screen; other areas under `tests/e2e/<area>/`. A new
   flow is a **step in that test**, built on its `createSetup` workspace and `ctx`, placed where it
   falls in the user's day (see, work, reorder, export, remove, import). Only start a new test
   when the area has none, and a one-flow spec only when the flow cannot share a window (another
   VS Code setting via `vscodeSettings`, which only the `page` fixture applies, another workspace
   shape, Keycloak).
2. **Never** add to `runSuites`, `sample-suite.ts` or a `suites/` folder, and never extend a
   `@deprecated` spec: they are references on their way out.

## Writing the step

3. **Arrange** from what `createSetup` already built; describe anything new declaratively in the
   workspace config (`tests/e2e/e2e-helper.ts`: collections with format, folders, requests,
   settings, auth, envs) rather than building it by hand. A step that needs collections of its own
   runs after the workspace's are removed, with its own `createSetup` and `ctx`.
4. **Act** through the exported actions (`tests/e2e/utils/page/actions.ts`) and the sidebar driver
   (`openBrunoSidebar(page)`, `tests/e2e/utils/page/sidebar/index.ts`); read their exports before
   writing a helper. A missing action goes into the page module, waits with `locator.waitFor` /
   `page.waitForFunction` for the DOM change that proves it is done, and does not assert.
5. **Assert** in the spec with `expect`, on what the user sees: the tree row, the editor pane,
   the file on disk (under `path.join(ctx.getCollection(name).location, name)`, since `location`
   is the folder the collection was created in), the exported artefact. Assert the
   unique value this step wrote, not a substring the fixture already carries.
6. **Clean up** at the end of the step so the next step starts from the setup's state; put the
   cleanup under a `// Cleanup` comment.
7. **Shape**: a double-quoted `"Verify ..."` title when the step checks behaviour, the action's
   name when it only acts (`'Clone request-1'`); a comment stating the behaviour as the first
   line; per-collection work loops over `ctx.collections` inside a `${format.toUpperCase()}
   collection` step using the `format` already destructured.
8. **Locate** by the sidebar driver's row locators (accessible names such as
   `HTTP GET request <name>`), `buildCommonLocators`, or a `data-testid` in the webview. If no
   stable locator exists, add a unique `data-testid` to the component (with the item's name in a
   loop) and its entry in `locators.ts`, rather than locating by text or index.
9. **VS Code gotchas** the step must respect: only rows in view exist (use `aria-setsize`, page
   rows into view); the quick input is one widget; the simple file dialog needs its prefill and,
   for a file, the row before Enter; a prompt opened right after a tab switch closes when the
   webview takes focus; menu-only commands run from the menu.
10. **Run it**: `npm run test:e2e -- tests/e2e/<area>/<filename>` (the spec's own `.test.ts` or
    `.spec.ts` name), then the area folder with
    `--workers=2` to catch waits that only hold on an idle machine. Debug from
    `test-results/<test>/error-context.md` first, then `--trace on`. Never run the whole suite.

## Checklist before done

- [ ] Flow lives as a step in the area's combined test, or the reason for a new spec is stated
- [ ] No raw selectors in the spec; new locators and actions in the page modules
- [ ] `expect` only in the spec; drivers wait, never assert
- [ ] No `page.waitForTimeout`, no `for (;;)`, every poll has a deadline; loop clicks carry a `timeout`
- [ ] Step cleans up what it made; collections live in `tmpDir`; nothing shared across tests
- [ ] Unique `data-testid`s added where needed, `locators.ts` updated
- [ ] No `test.only`, no `page.pause()`, no debug logging
- [ ] `npm run typecheck` passes; the spec ran (and its folder at two workers) and the hand-over names it
