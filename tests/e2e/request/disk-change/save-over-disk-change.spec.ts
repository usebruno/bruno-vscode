import * as fs from 'node:fs';
import * as path from 'node:path';
import { createSetup, type Workspace } from '../../e2e-helper';
import { test, expect } from '../../utils/fixtures';
import {
  activeEditor,
  editorLocators,
  expandCollection,
  openRequestEditor,
  saveFileByKeyboard,
  updateUrl
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';

const COLLECTION = 'Disk Change Collection';
const REQUEST = 'Edited Twice';
const SAVED_URL = 'https://example.com/saved';
const URL_EDITED_IN_BRUNO = 'https://example.com/edited-in-bruno';
const URL_EDITED_ON_DISK = 'https://example.com/edited-on-disk';
const NOTICE = `"${REQUEST}.yml" changed on disk while it has unsaved edits in Bruno`;
const CHANGES_TAB = `${REQUEST}.yml: as opened ↔ on disk`;

const workspace: Workspace = {
  collections: [
    {
      name: COLLECTION,
      format: 'yml',
      requests: [{ name: REQUEST, url: SAVED_URL, type: 'HTTP', method: 'GET' }]
    }
  ]
};

test('A request that changes on disk under unsaved edits: the change is announced, a save asks before overwriting, and the edits can be dropped', async ({ page, tmpDir }) => {
  const { sidebar, ctx } = await createSetup(workspace, page, tmpDir);
  const { workbench } = buildCommonLocators(page);
  await expandCollection(sidebar, COLLECTION);
  await openRequestEditor(page, REQUEST);

  const urlEditor = editorLocators(page).requestUrl.editor();
  await expect(urlEditor).toContainText(SAVED_URL);
  // A toast comes up over the URL bar and stays for as long as the pointer is on it, so a step
  // that leaves the pointer there moves it away before its save raises one.
  const movePointerOffUrlBar = () => editorLocators(page).responsePane().hover();
  const file = path.join(ctx.getCollection(COLLECTION).location, COLLECTION, `${REQUEST}.yml`);
  expect(fs.existsSync(file)).toBe(true);

  await test.step('Edit the request in Bruno, then rewrite its file on disk', async () => {
    // As an agent or a git checkout would, while the editor holds unsaved edits.
    await updateUrl(page, REQUEST, URL_EDITED_IN_BRUNO, { save: false });
    await expect(workbench.editorTab(REQUEST)).toHaveClass(/dirty/);

    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(SAVED_URL, URL_EDITED_ON_DISK));
  });

  await test.step("Verify the change is announced, and dismissing the notice keeps the edits", async () => {
    // The editor keeps showing the edits, so a notice says that the file changed under them.
    await workbench.notificationToastAction(NOTICE, /Clear Notification/).click();
    await expect(workbench.getNotificationToastByText(NOTICE)).toHaveCount(0);
    await expect(urlEditor).toContainText(URL_EDITED_IN_BRUNO);
    await expect(workbench.editorTab(REQUEST)).toHaveClass(/dirty/);
  });

  await test.step("Verify Cancel keeps the version on disk and the unsaved edits", async () => {
    // The save stops at a prompt, and declining it writes nothing.
    await urlEditor.click();
    await movePointerOffUrlBar();
    await saveFileByKeyboard(page);
    await expect(workbench.dialog()).toContainText(`"${REQUEST}.yml" changed on disk after you started editing it.`);
    expect(fs.readFileSync(file, 'utf8')).toContain(URL_EDITED_ON_DISK);

    const notSaved = activeEditor(page).getByText(`Not saved: "${REQUEST}.yml" changed on disk`);
    await workbench.dialogButton('Cancel').click();
    await expect(notSaved).toBeVisible();
    expect(fs.readFileSync(file, 'utf8')).toContain(URL_EDITED_ON_DISK);
    await expect(urlEditor).toContainText(URL_EDITED_IN_BRUNO);
    await expect(workbench.editorTab(REQUEST)).toHaveClass(/dirty/);

    await expect(notSaved).toBeHidden();
  });

  await test.step("Verify Overwrite saves the edits", async () => {
    // The edits replace the version on disk, and the editor is left with nothing unsaved.
    await urlEditor.click();
    await movePointerOffUrlBar();
    await saveFileByKeyboard(page);
    await workbench.dialogButton('Overwrite').click();

    await expect.poll(() => fs.readFileSync(file, 'utf8')).toContain(URL_EDITED_IN_BRUNO);
    await expect(workbench.editorTab(REQUEST)).not.toHaveClass(/dirty/);
    await expect(workbench.notificationToasts()).toHaveCount(0);
  });

  await test.step("Verify the next save of the request asks nothing", async () => {
    // The editor is back in step with the disk.
    await updateUrl(page, REQUEST, SAVED_URL);
    await movePointerOffUrlBar();
    await expect(workbench.dialog()).toBeHidden();
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toContain(SAVED_URL);
  });

  await test.step("Verify the notice shows what changed on disk, then drops the edits", async () => {
    // Show Changes opens a diff of the file as the editor read it against the file now, and the
    // notice comes back. Discard My Edits then leaves the editor showing the file as it is on disk.
    await updateUrl(page, REQUEST, URL_EDITED_IN_BRUNO, { save: false });
    await expect(workbench.editorTab(REQUEST).first()).toHaveClass(/dirty/);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(SAVED_URL, URL_EDITED_ON_DISK));

    await workbench.notificationToastAction(NOTICE, 'Show Changes').click();
    await expect(workbench.editorTab(CHANGES_TAB)).toBeVisible();
    await expect(workbench.diffOriginal()).toContainText(SAVED_URL);
    await expect(workbench.diffModified()).toContainText(URL_EDITED_ON_DISK);

    await workbench.notificationToastAction(NOTICE, 'Discard My Edits').click();
    await expect(editorLocators(page).requestUrl.editor()).toContainText(URL_EDITED_ON_DISK);
    await expect(workbench.editorTab(REQUEST).first()).not.toHaveClass(/dirty/);
    expect(fs.readFileSync(file, 'utf8')).toContain(URL_EDITED_ON_DISK);
  });
});
