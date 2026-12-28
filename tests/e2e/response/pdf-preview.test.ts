import { createSetup } from '../e2e-helper';
import { test, expect } from '../utils/fixtures';
import { activeEditor, editorLocators, openRequestEditor, sendRequest } from '../utils/page/actions';
import { TEST_SERVER_LOCAL_URL } from '../utils/urls';

test('PDF response preview', async ({ page, tmpDir }) => {
  await createSetup({
    collections: [{
      name: 'pdf-preview',
      format: 'yml',
      requests: [{ name: 'get-pdf', url: `${TEST_SERVER_LOCAL_URL}/pdf`, type: 'HTTP', method: 'GET' }]
    }]
  }, page, tmpDir);

  await test.step("Verify a PDF response renders in the preview", async () => {
    // The page's text comes from pdf.js, so it shows only once the document was parsed and rendered.
    await openRequestEditor(page, 'get-pdf');
    await sendRequest(activeEditor(page), 200);

    await expect(editorLocators(page).response.previewContainer()).toContainText('Hello from a PDF');
  });
});
