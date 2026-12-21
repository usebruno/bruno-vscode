import * as fs from 'fs';
import * as path from 'path';
import type { Frame, Page } from '@playwright/test';
import { test, expect } from '../utils/fixtures';
import {
  openBrunoSidebar,
  createCollection,
  findCollectionDir,
  openCollectionSettings,
  openEnvironmentsTab,
  saveFileByKeyboard
} from '../utils/page/actions';
import { buildCommonLocators } from '../utils/page/locators';
import type { Sidebar } from '../utils/page/sidebar';

/** Seed a collection environment on disk; the file watcher picks it up. */
function writeEnvironmentFile(collectionDir: string, name: string, vars: Record<string, string>): void {
  const envDir = path.join(collectionDir, 'environments');
  fs.mkdirSync(envDir, { recursive: true });
  const body = Object.entries(vars).map(([key, value]) => `  ${key}: ${value}`).join('\n');
  fs.writeFileSync(path.join(envDir, `${name}.bru`), `vars {\n${body}\n}\n`, 'utf8');
}

/** Open environment settings; "Configure" only appears once an environment exists. */
async function openEnvironmentSettings(
  page: Page,
  sidebar: Sidebar,
  collectionName: string,
  collectionDir: string
): Promise<Frame> {
  const settings = await test.step('open the collection with an environment on disk', async () => {
    writeEnvironmentFile(collectionDir, 'Local', { host: 'localhost' });
    return openCollectionSettings(sidebar, collectionName);
  });

  return test.step('the Environments tab opens with the .env section', async () => {
    const environments = await openEnvironmentsTab(page, settings);
    await expect(buildCommonLocators(environments).dotEnv.section()).toBeVisible();
    return environments;
  });
}

test.describe('.env files', () => {
  test('lists, edits and deletes .env files alongside environments', async ({ page, tmpDir }) => {
    const sidebar = await openBrunoSidebar(page);
    const collectionName = 'DotEnv Collection';
    await createCollection(sidebar, collectionName, tmpDir, 'bru');

    const collectionDir = findCollectionDir(tmpDir);
    const dotEnvPath = path.join(collectionDir, '.env');
    fs.writeFileSync(dotEnvPath, '# credentials\nHOST=localhost\n');
    const dotEnvLocalPath = path.join(collectionDir, '.env.local');
    fs.writeFileSync(dotEnvLocalPath, 'REGION=eu\n');

    const environments = await openEnvironmentSettings(page, sidebar, collectionName, collectionDir);
    const { dotEnv } = buildCommonLocators(environments);

    await test.step("Verify the save shortcut writes an environment edit to its file", async () => {
      // Ctrl/Cmd+S saves the environment shown, as its Save button does
      await buildCommonLocators(environments).environments.newVariableName().fill('port');
      await saveFileByKeyboard(page);

      await expect.poll(() => fs.readFileSync(path.join(collectionDir, 'environments', 'Local.bru'), 'utf8')).toContain('port');

      // The toast is gone before a later save raises the same one
      const savedToast = environments.getByText('Changes saved successfully');
      await expect(savedToast).toBeVisible();
      await expect(savedToast).toBeHidden();
    });

    await test.step('the .env file on disk is listed in the .env section', async () => {
      await dotEnv.section().click();
      await expect(dotEnv.file('.env')).toBeVisible();
    });

    await test.step('opening the file shows its variables in the table view', async () => {
      await dotEnv.file('.env').click();
      await expect(dotEnv.varRow('HOST')).toBeVisible();
    });

    await test.step('adding a variable and saving writes it to the file', async () => {
      await dotEnv.varNameInputs().last().fill('PORT');
      await dotEnv.save().click();

      await expect(environments.getByText('Changes saved successfully')).toBeVisible();
      const content = fs.readFileSync(dotEnvPath, 'utf8');
      expect(content).toContain('PORT=');
      expect(content).toContain('HOST=localhost');
    });

    await test.step('deleting the file removes it from disk and from the list', async () => {
      await dotEnv.deleteFile().click();
      await buildCommonLocators(environments).modal.confirm().click();

      await expect(environments.getByText('.env file deleted!')).toBeVisible();
      expect(fs.existsSync(dotEnvPath)).toBe(false);
      await expect(dotEnv.file('.env')).toBeHidden();
    });

    await test.step("Verify the save shortcut writes a .env edit to the file", async () => {
      // Ctrl/Cmd+S saves the .env file shown, as its Save button does. Nothing has saved this file
      // yet: the watcher's echo of a save resets the table, and could take a new edit with it
      await dotEnv.file('.env.local').click();
      await expect(dotEnv.varRow('REGION')).toBeVisible();
      await dotEnv.varNameInputs().last().fill('TOKEN');
      await saveFileByKeyboard(page);

      await expect.poll(() => fs.readFileSync(dotEnvLocalPath, 'utf8')).toContain('TOKEN=');
    });
  });

  test('keeps comments when saving from the raw view', async ({ page, tmpDir }) => {
    const sidebar = await openBrunoSidebar(page);
    const collectionName = 'DotEnv Raw Collection';
    await createCollection(sidebar, collectionName, tmpDir, 'bru');

    const collectionDir = findCollectionDir(tmpDir);
    const dotEnvPath = path.join(collectionDir, '.env.local');
    fs.writeFileSync(dotEnvPath, '# staging credentials\nTOKEN=abc\n');

    const environments = await openEnvironmentSettings(page, sidebar, collectionName, collectionDir);
    const { dotEnv } = buildCommonLocators(environments);

    await test.step('the raw view shows the file content including comments', async () => {
      await dotEnv.section().click();
      await dotEnv.file('.env.local').click();
      await dotEnv.viewRaw().click();
      await expect(dotEnv.rawEditor()).toContainText('# staging credentials');
    });

    await test.step('saving from the raw view preserves comments and values', async () => {
      await dotEnv.saveRaw().click();

      await expect(environments.getByText('Changes saved successfully')).toBeVisible();
      const content = fs.readFileSync(dotEnvPath, 'utf8');
      expect(content).toContain('# staging credentials');
      expect(content).toContain('TOKEN=abc');
    });
  });
});
