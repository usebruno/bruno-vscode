import type { Page, Frame } from '@playwright/test';
import { test, expect } from '../../utils/fixtures';
import {
  openBrunoSidebar,
  createCollection,
  createRequestByType,
  openRequest,
  openRequestPaneTab,
  runCommand,
  addQueryParam,
  setCodeMirrorValue,
  editRequestUrlEnd
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';

// Edit a path param's value via the hover popover over its `:param` token.
async function editPathParamViaPopover(
  page: Page,
  editor: Frame,
  paramName: string,
  value: string
): Promise<void> {
  const locators = buildCommonLocators(editor);

  const paramSpan = locators.requestUrl.highlightedToken(paramName);
  await expect(paramSpan).toBeVisible({ timeout: 5_000 });

  // Retry the hover: move off the token first so a fresh mouseover fires.
  const popover = locators.varPopover.container();
  await expect(async () => {
    await locators.requestUrl.editor().hover({ position: { x: 2, y: 2 } });
    await paramSpan.hover();
    await expect(popover).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 5_000 });

  const editableDisplay = locators.varPopover.editableDisplay();
  await expect(editableDisplay).toBeVisible({ timeout: 5_000 });
  await editableDisplay.click();

  const popoverEditor = locators.varPopover.editor();
  await expect(popoverEditor).toBeVisible({ timeout: 5_000 });

  // Retry select-all + type until the editor holds the full value.
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await expect(async () => {
    await popoverEditor.click();
    await expect(locators.varPopover.editorFocused()).toBeVisible({ timeout: 2_000 });
    await page.keyboard.press(`${modifier}+a`);
    await page.keyboard.type(value, { delay: 30 });
    const typed = (await locators.varPopover.editorLine().textContent())?.trim();
    expect(typed).toBe(value);
  }).toPass({ timeout: 5_000 });

  await page.keyboard.press('Enter');

  // Remove lingering popovers so they can't intercept clicks below the URL bar.
  await editor.evaluate(() => {
    document.querySelectorAll('.CodeMirror-brunoVarInfo').forEach((el) => el.remove());
  });
  await expect(locators.varPopover.all()).toHaveCount(0, { timeout: 5_000 });
}

// Read the path param value from the Params -> Path table.
async function getPathParamTableValue(editor: Frame): Promise<string> {
  const valueLine = buildCommonLocators(editor).paramsTable.pathValueCell();
  await expect(valueLine).toBeVisible({ timeout: 5_000 });
  return (await valueLine.textContent())?.trim() ?? '';
}

test.describe('Path parameters', () => {
  test('Edit request params and keep their descriptions', async ({ page, tmpDir }) => {
    const sidebar = await openBrunoSidebar(page);
    const collectionName = 'Path Param Collection';
    const requestName = 'Get User';
    const requestUrl = 'https://echo.usebruno.com/:userId';
    const paramValue = '42';
    const pathDescription = 'Identifier of the user to fetch';
    const queryDescription = 'Page of results to return';

    await createCollection(sidebar, collectionName, tmpDir);
    await createRequestByType(sidebar, collectionName, { name: requestName, url: requestUrl, method: 'GET' });

    const editor = await openRequest(page, sidebar, collectionName, requestName);
    const locators = buildCommonLocators(editor);

    await test.step('Describe the userId path param', async () => {
      await openRequestPaneTab(editor, 'Params');
      await setCodeMirrorValue(page, locators.paramsTable.pathDescriptionEditor(), pathDescription);
    });

    await editPathParamViaPopover(page, editor, 'userId', paramValue);

    await test.step("Verify the popover edit keeps the path param description", async () => {
      // Editing the value from the URL popover updates the value and leaves the description alone.
      await openRequestPaneTab(editor, 'Params');
      await expect(async () => {
        const value = await getPathParamTableValue(editor);
        expect(value).toBe(paramValue);
      }).toPass({ timeout: 5_000 });
      await expect(locators.paramsTable.pathDescriptionEditor()).toContainText(pathDescription);
    });

    await test.step("Verify query param descriptions survive URL and bulk edits", async () => {
      // A query param's description is not part of the URL or the bulk text, yet editing either keeps it.
      await addQueryParam(page, editor, 'page', '1');
      await setCodeMirrorValue(page, locators.paramsTable.queryDescriptionEditor(0), queryDescription);

      await editRequestUrlEnd(page, editor, 1, '2');
      await expect(locators.paramsTable.queryValueEditor(0)).toContainText('2');
      await expect(locators.paramsTable.queryDescriptionEditor(0)).toContainText(queryDescription);

      await locators.bulkEdit.toggle().click();
      await setCodeMirrorValue(page, locators.bulkEdit.editor(), 'page:3');
      await locators.bulkEdit.keyValueToggle().click();
      await expect(locators.paramsTable.queryValueEditor(0)).toContainText('3');
      await expect(locators.paramsTable.queryDescriptionEditor(0)).toContainText(queryDescription);
    });

    // Persistence: save to disk, close the tab, then reopen from a fresh editor and
    // confirm the edited value and both descriptions survive.
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+s`);
    await runCommand(page, 'View: Close Editor');

    const reopened = await openRequest(page, sidebar, collectionName, requestName);
    await openRequestPaneTab(reopened, 'Params');
    await expect(async () => {
      const value = await getPathParamTableValue(reopened);
      expect(value).toBe(paramValue);
    }).toPass({ timeout: 5_000 });
    const reopenedLocators = buildCommonLocators(reopened);
    await expect(reopenedLocators.paramsTable.pathDescriptionEditor()).toContainText(pathDescription);
    await expect(reopenedLocators.paramsTable.queryValueEditor(0)).toContainText('3');
    await expect(reopenedLocators.paramsTable.queryDescriptionEditor(0)).toContainText(queryDescription);
  });
});
