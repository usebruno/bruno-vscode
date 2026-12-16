# Bruno VS Code Extension Coding Standards

- No diffs unless an actual change is made, the code changes need to be as minimal as possible, avoid making unnecessary whitespace diffs. Make sure you check your code changes before committing and raising a PR.

## General Style Rules

- Use 2 spaces for indentation. No tabs, just spaces – keeps everything neat and uniform.

- Stick to single quotes for strings. For JSX/TSX attributes, use double quotes (e.g., <svg xmlns="..." viewBox="...">) to follow React conventions.

- Always add semicolons at the end of statements. It's like putting a period at the end of a sentence – clarity matters.

- A `return` statement is preceded by a blank line whenever any code comes before it in the same block. The blank line marks where the work ends and the result leaves.

  ```ts
  const entries = await readEntries(dir);
  const requests = entries.filter(isRequest);

  return requests.length + 1;
  ```

- Every `if` gets braces, with the body on its own line. No `if (check) return;` and no `if (check) doThing();` on one line: the braces make the branch visible when scanning and leave room for a second statement without a rewrite.

  ```ts
  if (!target) {
    return;
  }
  ```

## Punctuation and Spacing

- No trailing commas. Keep it clean, no extra commas hanging around.

- Always use parentheses around parameters in arrow functions. Even for single params – consistency is key.

- For multiline constructs, put opening braces on the same line, and ensure consistency. Minimum 2 elements for multiline.

- No newlines inside function parentheses. Keep 'em tight.

- Space before and after the arrow in arrow functions. `() => {}` is good.

- No space between function name and parentheses. `func()` not `func ()`.

- Semicolons go at the end of the line, not on a new line.

- No strict max length – write readable code, not cramped lines.

- Multiple expressions per line in JSX are fine – flexibility is nice.

## Tests

- Add tests for any new functionality or meaningful changes. If code is added, removed, or significantly modified, corresponding tests should be updated or created.

- Prioritise high-value tests over maximum coverage. Focus on testing behaviour that is critical, complex, or likely to break—don’t chase coverage numbers for their own sake.

- Write behaviour-driven tests, not implementation-driven ones. Tests should validate real expected output and observable behaviour, not internal details or mocked-out logic unless absolutely necessary.

- Minimise mocking unless it meaningfully increases clarity or isolates external dependencies. Prefer real flows where practical; only mock external services, slow systems, or non-deterministic behaviour.

- Keep tests readable and maintainable. Optimise for clarity over cleverness. Name tests descriptively, keep setup minimal, and avoid unnecessary abstraction.

- Aim for tests that fail usefully. When a test fails, it should clearly indicate what behaviour broke and why.

- Cover both the “happy path” and the realistically problematic paths. Validate expected success behaviour, but also validate error handling, edge cases, and degraded-mode behaviour when appropriate.

- Ensure tests are deterministic and reproducible. No randomness, timing dependencies, or environment-specific assumptions without explicit control.

- Avoid overfitting tests to current behaviour if future flexibility matters. Only assert what needs to be true, not incidental details.

- Use consistent patterns and helper utilities where they improve clarity. Prefer shared test utilities over copy-pasted setup code, but only when it actually reduces complexity.

- Tests should be fast enough to run continuously. Avoid long-running operations unless absolutely necessary; prefer lightweight fixtures and isolated units.

### E2E Tests

The Playwright tests drive a real VS Code window with the extension loaded from `dist/`. They live under `tests/e2e/**` and match `tests/e2e/**/*.spec.ts` and `tests/e2e/**/*.test.ts`. `docs/playwright-testing-guide.md` is the canonical guide: how the window is launched, the fixtures, the page modules, the combined-test shape and the VS Code behaviours the drivers handle.

Goal: Tests that are genuinely behavioural, maintainable, and safe at two workers.

Rules:
1. Tests verify user-visible behaviour, not implementation details.
   - Assert on what a user sees and gets: the sidebar tree, editor tabs and panes, quick picks and dialogs, files on disk, exported artefacts.
   - Avoid hardcoded waits, brittle selectors, checks on internal state, and "click then expect a mock was called" unless the user-visible behaviour is the point.

2. Tests are parallel-safe.
   - The fixture gives every window its own user data folder, extensions folder and workspace; a test never shares a temp folder, port, file or window state with another.
   - Collections are created in `tmpDir` under names unique to the test, and removed by the step that made them.
   - No ordering assumptions between tests; `workbench` is shared within a worker, so a test leaves the window as it found it.

3. No hardcoded mess.
   - Replace magic timeouts with waits on the DOM change that proves the step is done.
   - Replace brittle text or index selectors with role, accessible name, test id, or the sidebar driver's row locators.
   - Replace duplicated setup with `createSetup` and the fixtures.
   - Replace hardcoded absolute paths with `tmpDir` and the fixtures folder next to the spec.
   - Replace sleeps with waits for actual VS Code signals; no `page.waitForTimeout`, no `for (;;)`.

4. New flows go into the area's combined test (`tests/e2e/sidebar/sidebar-actions.test.ts` and `tests/e2e/collection/collection-lifecycle.test.ts`; the sidebar test is the reference for the step shape) as a `test.step` built on that test's `createSetup` and `ctx`. A new spec is for a new area, or a flow that cannot share a window.

5. Every step follows the same shape:
   - Arrange: the workspace from `createSetup`, plus what the step itself needs.
   - Act: real user actions through the exported actions and the sidebar driver.
   - Assert: the observable outcome, with `expect` in the spec.
   - Cleanup: the step removes what it created, so the next step starts from the setup's state.

6. Locators and actions live in the page modules under `tests/e2e/utils/page/*` — never inline raw selectors in a spec. Drivers synchronise with `locator.waitFor` and bounded polls and do not assert; `expect` belongs in the spec, or in the shared checks of `assertions.ts`. See the **Page modules** and **Rules** sections of `docs/playwright-testing-guide.md`.

When reviewing a test file:
- Tell behavioural tests from non-behavioural ones.
- Flag brittle selectors, hardcoded waits, shared state, serial dependencies, assertions in drivers, and fake assertions.
- Rewrite against the guide's patterns for a VS Code window.
- Keep them parallel-ready.
- Explain briefly why each rewrite is better.

## UI Specific instructions

### React

- Styling depends on where the component lives:
  - The light screens (`src/webview/screens/**`) use Tailwind classes only, colours included: no styled-components, no `StyledWrapper`, no inline `style`. Colours come only from the palette in `tailwind.screens.config.mjs` (VS Code theme colours named by id, e.g. `bg-editor-background`), and no class takes an arbitrary value (`bg-[#1e1e1e]`, `w-[30%]`): what Tailwind lacks becomes a named utility in that config.
  - The full app (the rest of `src/webview`) keeps the rules it was ported with:
    - Use styled component's theme prop to manage CSS colors and not CSS variables when in the context of a styled component or any react component using the styled component
    - Styled Components are used as wrappers to define both self and children components style, tailwind classes are used specifically for layout based styles.
    - Styled Component CSS might also change layout but tailwind classes shouldn't define colors.
- MUST: Prefer custom hooks for business logic, data fetching, and side-effects.
- MUST: Avoid `useEffect` unless absolutely needed. Prefer derived state, event handlers.
- SHOULD: Memoize only when necessary (`useMemo`/`useCallback`), and prefer moving logic into hooks first.
- MUST: Do not use namespace access for hooks in app code (e.g., `React.useCallback`, `React.useMemo`, `React.useState`). Import hooks directly.
  - Correct: `import { useCallback, useMemo, useState } from 'react';`
  - Avoid: `import * as React from 'react';` then `React.useCallback(...)`
- Add `data-testid` to testable elements for Playwright. Every test id is unique on the page: an element rendered in a loop or once per item carries the item's name or some identifier in its id, never a bare id shared by its siblings.
- Co-locate utilities that are truly component-specific next to the component, otherwise place shared items under a common folder
- Avoid mixed controlled and uncontrolled state in React components. A component is either controlled or uncontrolled. State needs a single source of truth instead of being computed by props and then recomputed internally.
- SHOULD: Use derived state variables instead of adding unneeded `React.useState` / `useState` hooks.


## Readability and Abstractions

- Extract abstractions that improve readability or serve clear, anticipated reuse.
- Avoid abstractions that add complexity without improving clarity or earning reuse.
- Names for functions need to be concise and descriptive.
- Add in JSDoc comments to add more details to the abstractions if needed.
- Follow functional programming but just enough to be readable, we don't need to go as deep as ADTs and Monads, we want to keep the code pipeline obvious and easy for everyone to read and contribute to.
- Avoid single line abstractions where all that's being done is increasing the call stack with one additional function.
- Add in meaningful comments instead of obvious ones where complex code flow is explained properly.
- Avoid optional chaining (`?.`) where it doesn't make sense — it hides whether a value can genuinely be null and works against TypeScript's guarantees. Only use it when the null case is handled right there (fallback, early return, or guard); otherwise fix the type or narrow first.

## Data Copies and Mutations

- MUST: Do not use `cloneDeep` (or equivalent deep clones) in new code. Deep-cloning large objects (collections, environments, request trees) allocates huge heap copies that are often unnecessary.
- MUST: If a mutation requires a copy, make that copy at the call site - copy only the data that will actually be mutated, as shallowly as possible.
- Prefer in-place updates of owned draft/local state, immutable updates of the changed path only (`{ ...obj, field: next }`, array spreads, etc.), or a targeted clone of the subtree being edited — not a defensive deep clone of the whole object graph inside helpers.
- Existing `cloneDeep` call sites may remain until touched; when modifying such code, replace the deep clone with a call-site copy of the minimal data needed.

Remember, these rules are here to make our codebase harmonious. If something doesn't fit perfectly, let's chat about it. Happy coding! 🚀