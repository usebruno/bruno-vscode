import * as fs from 'fs';
import * as path from 'path';
import type { Frame, Page } from '@playwright/test';
import { test, expect } from '../../utils/fixtures';
import {
  openBrunoSidebar,
  createCollection,
  createRequestByType,
  openRequest,
  openRequestPaneTab,
  sendRequest
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';
import { answerFileDialog } from '../../utils/page/prompts';

const TEST_SERVER = 'http://127.0.0.1:8081';

/**
 * Switch the body to "File / Binary" mode and attach `filePath` to the first file row.
 * The fixture turns on the simple file dialog, the one a remote or WSL window shows.
 */
async function attachFileBody(page: Page, editor: Frame, filePath: string): Promise<void> {
  const body = buildCommonLocators(editor).requestBody;

  await openRequestPaneTab(editor, 'Body');
  await body.modeSelector().click();
  await body.modeOption('file').click();
  await body.addFile().click();

  await body.selectFile().click();
  await answerFileDialog(page, filePath, 'file');

  // The row shows the file name once the pick lands in state
  await expect(body.selectedFileName()).toHaveText(path.basename(filePath), { timeout: 10_000 });
}

test.describe('Request body: File / Binary', () => {
  test('the picked file is uploaded as the raw request body', async ({ page, tmpDir }) => {
    const sidebar = await openBrunoSidebar(page);
    const collectionName = 'File Body';
    const requestName = 'Upload File';
    const fileContent = 'first line\nsecond line\n';

    // Outside the collection directory, like a file picked from ~/Downloads — stored as an absolute path
    const payloadPath = path.join(tmpDir, 'payload.txt');
    fs.writeFileSync(payloadPath, fileContent, 'utf8');

    await createCollection(sidebar, collectionName, tmpDir);

    await createRequestByType(sidebar, collectionName, { name: requestName, url: `${TEST_SERVER}/raw-body`, method: 'POST' });

    const editor = await openRequest(page, sidebar, collectionName, requestName);
    await attachFileBody(page, editor, payloadPath);
    await sendRequest(editor, 200);

    // Ask the server what arrived — a request with no body still comes back 200
    const res = await fetch(`${TEST_SERVER}/get-raw-body`);
    const sent = (await res.json()) as { contentType: string | null; body: string };

    expect(sent.body).toBe(fileContent);
    // Filled in from the file extension when the file is picked
    expect(sent.contentType).toBe('text/plain; charset=utf-8');
  });
});
