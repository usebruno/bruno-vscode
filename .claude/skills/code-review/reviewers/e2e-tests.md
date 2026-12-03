# E2E tests reviewer

**Scope:** files under `tests/e2e/**`.

Adopt the reviewer persona and return findings in the output contract defined in `_contract.md`.

Review the diff against **`.claude/rules/testing.md`** and the `tests/e2e` block of
**`.coderabbit.yaml`** (read both; `docs/playwright-testing-guide.md` is the long form). Report
violations with `file:line`, severity:

- **blocker** — `test.only`; `page.pause()`; an `expect` inside `tests/e2e/utils/page/*` outside
  the shared checks of `assertions.ts`, other than `expect(...).toPass()` as a retry around a
  flaky interaction; `page.waitForTimeout` or a
  sleep; `for (;;)` or a poll without a deadline.
- **blocker** — a new flow added as a spec of its own when its area has a combined test
  (`sidebar/sidebar-actions.test.ts`, `collection/collection-lifecycle.test.ts`) it could join as
  a step, unless the flow cannot share a window (another VS Code setting, another workspace shape,
  an external dependency) and the PR says so; anything added to `runSuites`, `sample-suite.ts` or a `suites/` folder; a `@deprecated`
  spec extended.
- **suggestion** — raw selectors in a spec instead of `buildCommonLocators`, the actions or the
  sidebar driver; a driver that validates the test's intent or refuses what the extension allows;
  a wait for the wrong sign (a count of rendered rows instead of `aria-setsize`, a prompt told
  apart by the wrong attribute, Enter before the file dialog shows the row); a `click` / `fill` /
  `boundingBox` in a loop without its own `timeout`.
- **suggestion** — a step that checks behaviour without a `"Verify ..."` title (a step that only
  acts, such as `'Clone request-1'`, is named for the action), or without its behaviour comment,
  assertions and cleanup; a per-collection loop not wrapped in a `${format.toUpperCase()} collection` step; shared
  temp folders, fixed ports or reliance on another test's state; a request pointed at the hosted
  testbench for something the local server could serve.
- **suggestion** — a non-discriminating assertion that passes even if the change under test
  never happened; a changed `data-testid` without the `locators.ts` update.
- **suggestion** — a renamed or removed helper still named in `docs/playwright-testing-guide.md`; the
  PR not saying which specs ran.
