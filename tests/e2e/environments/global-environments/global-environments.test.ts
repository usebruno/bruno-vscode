import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FrameLocator, Page } from '@playwright/test';

import { createSetup, type Workspace } from '../../e2e-helper';

import { expect, test } from '../../utils/fixtures';
import { activeEditor, closeAllEditors, closeEditorTab, openRequestEditor, removeCollection, runCommand, selectEnvironment } from '../../utils/page/actions';
import { GlobalEnvironments } from '../../utils/page/global-environments';
import { buildCommonLocators } from '../../utils/page/locators';
import { TEST_SERVER_LOCAL_URL } from '../../utils/urls';

const VARIABLES = {
  token: {
    key: 'token',
    value: 'abc123'
  }
};
const POSTMAN_ENVIRONMENT = path.join(__dirname, 'fixtures', 'postman-environment.json');

// One request whose URL refers to a variable only a global environment has.
const workspace: Workspace = {
  collections: [
    {
      name: 'global-env-collection',
      format: 'bru',
      requests: [{ name: 'uses-token', url: `${TEST_SERVER_LOCAL_URL}/{{token}}`, type: 'HTTP', method: 'GET' }]
    }
  ]
};

const toast = (page: Page, text: string) => buildCommonLocators(page).workbench.getNotificationToastByText(text);

// The value the hover card shows for `{{token}}` in the request's URL.
async function readVariableInUrl(editor: FrameLocator, variableName: string): Promise<string> {
  const { requestUrl, varPopover } = buildCommonLocators(editor);

  // A card left from an earlier hover would be read in place of the new one
  await varPopover.all().evaluateAll((popovers) => popovers.forEach((popover) => popover.remove()));
  await requestUrl.highlightedToken(variableName).hover();

  return varPopover.editableDisplay().innerText();
}

// ---- steps --------------------------------------------------------------------

async function verifyEmptyScreen(screen: GlobalEnvironments) {
  const ui = await screen.open();

  await expect(ui.emptyState()).toContainText('No Global Environments');

  await test.step("Verify create environment button", async () => {
    // With no environment yet, the screen offers to create one or import one.
    await expect(ui.create()).toBeVisible();
  });
  await test.step("Verify import environment button", async () => {
    await expect(ui.importFromEmptyState()).toBeVisible();
  });
}

async function verifyCreateAndEdit(page: Page, screen: GlobalEnvironments) {
  let ui = await screen.locators();
  const { workbench } = buildCommonLocators(page);

  await test.step("Verify a new environment is selected and that it becomes the active one", async () => {
    // The name is asked in a VS Code input box, and each new environment takes the active mark from the one before.
    await screen.create('Local');

    await expect(toast(page, 'Global environment created!')).toBeVisible();
    await expect(ui.title()).toHaveText('Local');
    await expect(ui.activeCheckmark('Local')).toBeVisible();

    await screen.create('Staging');

    await expect(ui.title()).toHaveText('Staging');
    await expect(ui.activeCheckmark('Staging')).toBeVisible();
    await expect(ui.activeCheckmark('Local')).toHaveCount(0);
    await expect(ui.items()).toHaveCount(2);
  });

  await test.step("Verify a name that is taken is refused", async () => {
    // The input box says why and stays open, so nothing is created.
    await screen.startCreateFlow();
    await workbench.quickInputBox().fill('local');

    await expect(workbench.quickInputMessage()).toContainText('Environment already exists');

    await page.keyboard.press('Escape');

    await expect(workbench.quickInputBox()).toBeHidden();
    await expect(ui.items()).toHaveCount(2);
  });

  await test.step("Verify variables are saved by the button and by the shortcut", async () => {
    // An edit marks its environment as unsaved until it is saved.
    await screen.addVariable('host', 'localhost');
    await expect(ui.unsavedMark('Staging')).toBeVisible();

    await screen.save();

    await expect(toast(page, 'Changes saved successfully')).toBeVisible();
    await expect(ui.unsavedMark('Staging')).toHaveCount(0);

    await screen.addVariable(VARIABLES.token.key, VARIABLES.token.value);
    await expect(ui.unsavedMark('Staging')).toBeVisible();

    await screen.save('shortcut');

    await expect(ui.unsavedMark('Staging')).toHaveCount(0);
  });

  await test.step("Verify an unsaved edit survives hiding the screen", async () => {
    // VS Code destroys the screen's webview while its tab is hidden; the host keeps the edit and sends it back once the tab is shown again.
    await screen.select('Staging');
    await screen.setVariableValue('host', '127.0.0.1');
    // The mark on an environment that is not selected comes from the host: the edit has reached it
    await screen.select('Local');
    await expect(ui.unsavedMark('Staging')).toBeVisible();

    await runCommand(page, 'File: New Untitled Text File');
    await expect(workbench.editorTab('Untitled-1')).toBeVisible();

    ui = await screen.open();
    await expect(ui.unsavedMark('Staging')).toBeVisible();
    await screen.select('Staging');
    await expect(ui.variableValue('host')).toContainText('127.0.0.1');

    await screen.save();

    await expect(ui.unsavedMark('Staging')).toHaveCount(0);

    // Cleanup
    await closeEditorTab(page, 'Untitled-1');
  });
}

async function verifyUsageOfEnvironment(page: Page, screen: GlobalEnvironments, location: string) {
  const { sidebar } = await createSetup(workspace, page, location);
  const editor = activeEditor(page);
  const { workbench } = buildCommonLocators(page);

  await test.step("Verify a request resolves a variable of the active global environment", async () => {
    // The request page is the full app: it learns of the screen's saves through the host.
    await openRequestEditor(page, 'uses-token');

    await expect(buildCommonLocators(editor).environments.activeGlobalName()).toHaveText('Staging');
    expect(await readVariableInUrl(editor, VARIABLES.token.key)).toBe(VARIABLES.token.value);
  });

  await test.step("Verify the request page's selector switches the global environment", async () => {
    // The selector's Global tab picks the active environment; the screen and the request page follow each other.
    await selectEnvironment(editor, 'Local', 'global');

    const ui = await screen.open();
    await expect(ui.activeCheckmark('Local')).toBeVisible();

    await screen.activate('Staging');
    await workbench.editorTab('uses-token').click();
    await expect(buildCommonLocators(editor).environments.activeGlobalName()).toHaveText('Staging');
  });

  await test.step("Verify a variable marked secret is masked in the request", async () => {
    // Once secret, the hover card shows asterisks in place of the value.
    await screen.open();
    await screen.markSecret(VARIABLES.token.key);
    await screen.save();

    await workbench.editorTab('uses-token').click();
    await expect.poll(() => readVariableInUrl(editor, VARIABLES.token.key)).toMatch(/^\*+$/);
  });

  // Cleanup
  await closeAllEditors(page);
  await removeCollection(sidebar, 'global-env-collection');
  await screen.open();
}

async function verifyActions(page: Page, screen: GlobalEnvironments) {
  const ui = await screen.locators();

  await test.step("Verify rename", async () => {
    // The input box opens with the current name; the row and the title take the new one.
    await screen.rename('Local', 'Dev');

    await expect(toast(page, 'Environment renamed!')).toBeVisible();
    await expect(ui.title()).toHaveText('Dev');
    await expect(ui.item('Local')).toHaveCount(0);
  });

  await test.step("Verify copy", async () => {
    // The copy takes the saved variables and is selected; the active environment stays active.
    await screen.copy('Staging', 'Prod');

    await expect(toast(page, 'Global environment copied')).toBeVisible();
    await expect(ui.title()).toHaveText('Prod');
    await expect(ui.variableRow('host')).toBeVisible();
    await expect(ui.variableRow('token')).toBeVisible();
    await expect(ui.activeCheckmark('Staging')).toBeVisible();
  });

  await test.step("Verify activation of another environment", async () => {
    // One environment is active at a time.
    await screen.activate('Dev');

    await expect(toast(page, 'Environment "Dev" activated')).toBeVisible();
    await expect(ui.activeCheckmark('Staging')).toHaveCount(0);
  });

  await test.step("Verify delete", async () => {
    // The question says what deleting does, and more for the active environment. Cancel keeps it; Delete removes it.
    await test.step("Verify delete message of an inactive environment and cancel delete", async () => {
      const question = await screen.delete('Prod', 'Cancel');

      expect(question).toContain('This permanently deletes Prod. This cannot be undone.');
      expect(question).not.toContain('active environment');
      await expect(ui.item('Prod')).toBeVisible();
    })

    await test.step('Activate the environment to delete', async () => {
      await screen.activate('Prod');
    })

    await test.step("Verify delete message of active environment and confirm delete", async () => {
      const question = await screen.delete('Prod');

      expect(question).toContain('This permanently deletes Prod. This cannot be undone.');
      expect(question).toContain('Prod is your active environment. Deleting it leaves no global environment selected.');
      await expect(toast(page, 'Environment deleted successfully')).toBeVisible();
    })

    await test.step("Verify the environment is gone and no environment is active", async () => {
      await expect(ui.items()).toHaveCount(2);
      await expect(ui.activeCheckmark('Dev')).toHaveCount(0);
      await expect(ui.activeCheckmark('Staging')).toHaveCount(0);
    })
  });

  await test.step("Verify a row's right-click menu", async () => {
    // The menu holds the row's actions in place of Cut, Copy and Paste, and acts on its row, selected or not.
    await screen.select('Dev');

    expect(
      await screen.readContextMenu('Staging')
    ).toEqual(['Export', 'Rename', 'Copy', 'Delete']);

    await screen.copy('Staging', 'Staging 2', 'row menu');

    await expect(ui.title()).toHaveText('Staging 2');
    await expect(ui.variableRow('host')).toBeVisible();

    // Cleanup
    await screen.delete('Staging 2');
    await expect(ui.items()).toHaveCount(2);
  });
}

async function verifyExport(page: Page, screen: GlobalEnvironments, directory: string) {
  const readExport = (...segments: string[]) => {
    return JSON.parse(fs.readFileSync(path.join(directory, ...segments), 'utf8'))
  };

  // Create the export directory
  fs.mkdirSync(directory);

  await test.step("Verify one environment is exported as a file named after it", async () => {
    // The file holds no uids, and a secret keeps its name but not its value. The notification offers to show it.
    await screen.export(directory, { includeOnly: ['Staging'] });
    await expect(toast(page, 'Exported successfully to Staging.json')).toBeVisible();
    await expect(
      buildCommonLocators(page).workbench.notificationToastAction('Exported successfully to Staging.json', /^Reveal in /)
    ).toBeVisible();

    expect(readExport('Staging.json')).toEqual({
      name: 'Staging',
      variables: [
        { name: 'host', value: '127.0.0.1', type: 'text', enabled: true, secret: false },
        { name: 'token', value: '', type: 'text', enabled: true, secret: true }
      ],
      info: {
        type: 'bruno-environment',
        exportedAt: expect.any(String),
        exportedUsing: expect.stringMatching(/^Bruno VS Code Extension\/v\d/)
      }
    });
  });

  await test.step("Verify an export from a row's menu takes that environment, and does not overwrite a file", async () => {
    // Only the row's environment is ticked, and a name that is taken on disk gets a suffix.
    await screen.export(directory, { useContextMenuFor: 'Staging' });
    await expect(toast(page, 'Exported successfully to Staging copy.json')).toBeVisible();
  });

  await test.step("Verify several environments are exported into one file", async () => {
    // More than one environment brings the format question; this answer writes them all to one file.
    await screen.export(directory, { format: 'Single JSON file' });
    await expect(toast(page, 'Exported successfully to bruno-global-environments.json')).toBeVisible();

    const { environments } = readExport('bruno-global-environments.json');

    expect(environments.map(({ name }: { name: string }) => name)).toEqual(['Dev', 'Staging']);
  });

  await test.step("Verify several environments are exported as a file each, in a folder", async () => {
    // The other answer writes a folder with a file per environment.
    await screen.export(directory, { format: 'Separate files in folder' });
    await expect(toast(page, 'Environments exported successfully to bruno-global-environments folder')).toBeVisible();

    expect(
      fs.readdirSync(path.join(directory, 'bruno-global-environments')).sort()
    ).toEqual([
      'Dev.json',
      'Staging.json'
    ]);
    expect(
      readExport('bruno-global-environments', 'Dev.json')
    ).toMatchObject({
      name: 'Dev',
      variables: []
    });
  });
}

async function verifyImport(page: Page, screen: GlobalEnvironments, directory: string) {
  const ui = await screen.locators();

  await test.step("Verify importing a Bruno export", async () => {
    // A name that is taken gets a suffix, and the last environment imported becomes the active one.
    await screen.importFile(path.join(directory, 'bruno-global-environments.json'));
    await expect(toast(page, '2 environments imported successfully')).toBeVisible();

    await test.step("Verify imported environments names' are made unique", async () => {
      await expect(ui.item('Dev copy')).toBeVisible();
      await expect(ui.item('Staging copy')).toBeVisible();
    });

    await test.step("Verify the last imported environment is active", async () => {
      await expect(ui.activeCheckmark('Staging copy')).toBeVisible();
      await expect(ui.title()).toHaveText('Staging copy');

      await expect(ui.variableValue('host')).toContainText('127.0.0.1');
      await expect(ui.variableSecret('token')).toBeChecked();
    });

  });

  await test.step("Verify importing a Postman environment", async () => {
    // The format is read from the file; the environment keeps its Postman name and values.
    await screen.importFile(POSTMAN_ENVIRONMENT);
    await expect(toast(page, 'Environment imported successfully')).toBeVisible();

    await expect(ui.activeCheckmark('Postman Env')).toBeVisible();
    await expect(ui.variableValue('region')).toContainText('eu-west-1');
  });

  await test.step("Verify a file that is not JSON is refused", async () => {
    // The error names the file and nothing is added.
    const brokenFile = path.join(directory, 'broken.json');
    fs.writeFileSync(brokenFile, '{');

    await screen.importFile(brokenFile);

    await expect(toast(page, 'Unable to parse JSON file: broken.json')).toBeVisible();
    await expect(ui.items()).toHaveCount(5);

    // Cleanup
    await runCommand(page, 'Notifications: Clear All Notifications');
  });
}

async function verifyUnsavedChanges(page: Page, screen: GlobalEnvironments) {
  let ui = await screen.locators();

  await test.step("Verify closing with unsaved changes asks what to do with them", async () => {
    // The question comes once the tab is closed, whichever environment is shown; Cancel brings the screen back with the edit.
    await screen.select('Staging');
    await screen.setVariableValue('host', 'cancelled.example');
    await screen.select('Dev');
    await expect(ui.unsavedMark('Staging')).toBeVisible();

    const question = await screen.close('Cancel');
    expect(question).toContain('Do you want to save the changes you made to the global environment "Staging"?');

    ui = await screen.locators();
    await expect(ui.title()).toHaveText('Dev');
    await expect(ui.unsavedMark('Staging')).toBeVisible();
    await screen.select('Staging');
    await expect(ui.variableValue('host')).toContainText('cancelled.example');
  });

  await test.step("Verify Don't Save drops the edit", async () => {
    // The screen closes, and comes back with the saved value.
    await screen.close('Don\'t Save');
    ui = await screen.open();
    await screen.select('Staging');

    await expect(ui.variableValue('host')).toContainText('127.0.0.1');
    await expect(ui.unsavedMark('Staging')).toHaveCount(0);
  });

  await test.step("Verify Save keeps the edit", async () => {
    // The edit is saved as the screen closes, whichever environment was shown.
    await screen.setVariableValue('host', 'saved.example');
    await screen.select('Dev');
    await expect(ui.unsavedMark('Staging')).toBeVisible();

    await screen.close('Save');
    await expect(toast(page, 'Changes saved successfully')).toBeVisible();

    ui = await screen.open();
    await screen.select('Staging');

    await expect(ui.variableValue('host')).toContainText('saved.example');
    await expect(ui.unsavedMark('Staging')).toHaveCount(0);
  });
}

async function verifyRemoval(screen: GlobalEnvironments) {
  const ui = await screen.locators();

  await test.step("Verify deleting all environments brings the empty screen back", async () => {
    for (const name of ['Dev', 'Staging', 'Dev copy', 'Staging copy', 'Postman Env']) {
      await screen.delete(name);
    }

    await expect(ui.emptyState()).toBeVisible();
  });
}

// ---- test ---------------------------------------------------------------------

test('Global environments', async ({ workbench, tmpDir }) => {
  test.slow();

  const screen = new GlobalEnvironments(workbench);
  const exportDirectory = path.join(tmpDir, 'exports');

  await test.step('Empty screen', () => verifyEmptyScreen(screen));
  await test.step('Create and edit', () => verifyCreateAndEdit(workbench, screen));
  await test.step('Usage of environment', () => verifyUsageOfEnvironment(workbench, screen, tmpDir));
  await test.step('Environment actions', () => verifyActions(workbench, screen));
  await test.step('Export', () => verifyExport(workbench, screen, exportDirectory));
  await test.step('Import', () => verifyImport(workbench, screen, exportDirectory));
  await test.step('Unsaved changes', () => verifyUnsavedChanges(workbench, screen));
  await test.step('Remove', () => verifyRemoval(screen));

  await screen.close();
});
