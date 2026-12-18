import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';

import { expect, test } from '../utils/fixtures';
import {
  activeEditor,
  newTransientRequest,
  openBrunoSidebar,
  reloadWindow,
  sendRequest,
  setRequestUrl,
} from '../utils/page/actions';
import { buildCommonLocators } from '../utils/page/locators';
import { TEST_SERVER_LOCAL_URL } from '../utils/urls';

const REQUEST_NAME = 'Untitled 1';
const EDITED_URL = `${TEST_SERVER_LOCAL_URL}/ping?restored=after-reload`;

// ---- workbench pieces ---------------------------------------------------------

/** What the editor in front shows. */
const editor = (page: Page) => buildCommonLocators(activeEditor(page));

/** The Scratch collection unsaved requests live in, under the extension's global storage. */
const scratchCollection = (userDataDir: string) =>
  path.join(userDataDir, 'User', 'globalStorage', 'bruno-api-client.bruno', 'scratch');

// ---- steps --------------------------------------------------------------------

async function verifyRestore(page: Page) {
  const { workbench } = buildCommonLocators(page);
  const sidebar = await openBrunoSidebar(page);

  await test.step("Verify an edited request comes back after a window reload", async () => {
    // VS Code restores an unsaved request's tab across a reload or restart, with the edits made to it.
    const pane = await newTransientRequest(sidebar, 'HTTP');

    await setRequestUrl(page, pane, EDITED_URL);
    await expect(buildCommonLocators(pane).requestUrl.editor()).toContainText(EDITED_URL);

    await reloadWindow(page);

    await expect(workbench.editorTab(REQUEST_NAME)).toBeVisible();
    await expect(editor(page).requestUrl.editor()).toContainText(EDITED_URL);
  })

  await test.step("Verify a sent request comes back without its response", async () => {
    // The response, and the request as sent with its secrets resolved, are not kept: only the request as written.
    await sendRequest(activeEditor(page), 200);

    await reloadWindow(page);

    await expect(editor(page).requestUrl.editor()).toContainText(EDITED_URL);
    await expect(editor(page).response.statusCode()).toBeHidden();
  })
}

async function verifyMissingCollection(page: Page, userDataDir: string) {
  const { workbench } = buildCommonLocators(page);

  await test.step("Verify a request whose collection is gone is not restored", async () => {
    // With its collection deleted the request cannot be loaded: its tab is closed and a warning names it.
    const scratch = scratchCollection(userDataDir);
    expect(fs.existsSync(scratch)).toBe(true);
    fs.rmSync(scratch, { recursive: true, force: true });

    await reloadWindow(page);

    await expect(workbench.getNotificationToastByText(`"${REQUEST_NAME}" could not be restored`)).toBeVisible();
    await expect(workbench.editorTab(REQUEST_NAME)).toBeHidden();
  })
}

// ---- test ---------------------------------------------------------------------

// Reloads the window, so it runs in a window of its own rather than the sidebar's shared one.
test('Transient requests: restored after a window reload, without the response, unless the collection is gone', async ({ page, userDataDir }) => {
  test.slow();

  await test.step('Restore', () => verifyRestore(page));
  await test.step('Missing collection', () => verifyMissingCollection(page, userDataDir));
});
