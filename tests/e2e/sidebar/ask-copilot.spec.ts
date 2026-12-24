import { createSetup, type Workspace } from '../e2e-helper';
import { test, expect } from '../utils/fixtures';
import { expandCollection, openRequestEditor } from '../utils/page/actions';
import { buildCommonLocators } from '../utils/page/locators';
import { TEST_SERVER_LOCAL_URL } from '../utils/urls';

const COLLECTION = 'Ask Copilot Collection';
const REQUEST = 'Create Refund';
const QUESTIONS = ['Write tests', 'Explain', 'Document', 'Ask something else'];

const workspace: Workspace = {
  collections: [
    {
      name: COLLECTION,
      format: 'yml',
      requests: [{ name: REQUEST, url: `${TEST_SERVER_LOCAL_URL}/api/echo/json`, type: 'HTTP', method: 'POST' }]
    }
  ]
};

// The fixture's window has VS Code's AI features off, which hides Ask Copilot.
test.use({ vscodeSettings: { 'chat.disableAIFeatures': false } });

test('Ask Copilot opens the chat on a request, from its sidebar row and from the editor title', async ({ page, tmpDir }) => {
  const { sidebar } = await createSetup(workspace, page, tmpDir);
  const { workbench } = buildCommonLocators(page);
  await expandCollection(sidebar, COLLECTION);
  await openRequestEditor(page, REQUEST);

  // VS Code offers the action only where its chat is: a build or a machine without it has nothing to test.
  const isOffered = await workbench.editorTitleAction('Ask Copilot')
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true, () => false);
  test.skip(!isOffered, 'VS Code\'s chat is not available in this window');

  await test.step("Verify Ask Copilot on a request row offers its questions", async () => {
    // The pick names the request and lists what can be asked.
    await sidebar.itemAction(REQUEST, 'ask-copilot');
    await expect(workbench.quickInput()).toContainText(`Ask Copilot about "${REQUEST}"`);
    for (const question of QUESTIONS) {
      await expect(workbench.quickPickItem(question)).toBeVisible();
    }
  });

  await test.step("Verify a picked question opens the chat with the request attached", async () => {
    // The question is left in the chat's input for the user to send, beside the request's file.
    await workbench.quickPickItem('Write tests').click();
    await expect(workbench.chatInput()).toContainText('Write tests for this Bruno request');
    await expect(workbench.chatAttachment(`${REQUEST}.yml`).first()).toBeVisible();
  });

  await test.step("Verify Ask Copilot in the editor title asks about the open request", async () => {
    // The title bar's action means the request in the editor.
    await workbench.editorTitleAction('Ask Copilot').click();
    await expect(workbench.quickInput()).toContainText(`Ask Copilot about "${REQUEST}"`);

    await page.keyboard.press('Escape');
    await expect(workbench.quickInput()).toBeHidden();
  });
});
