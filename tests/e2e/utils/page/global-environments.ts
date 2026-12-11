import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { closeEditorTab, runCommand, saveFileByKeyboard } from './actions';
import { buildCommonLocators } from './locators';
import { answerFileDialog, answerInputBox, pickQuickItem } from './prompts';
import { focusContextMenuItem, openBrunoSidebar } from './sidebar';
import { getWebviewByTitle } from './webviews';

const PANEL_TITLE = 'Global Environments';

/**
 * Two writes to the global environments store in quick succession can lose the first one
 * (`.claude/rules/extension-host.md`, Persistence), and the store does not guard against it.
 */
const STORE_SETTLE_MS = 500;

export type ExportFormat = 'Single JSON file' | 'Separate files in folder';

/** The export button's picker starts with every environment ticked, a row menu's with that row's only. */
type ExportOptions =
  | { includeOnly?: string[]; format?: ExportFormat; useContextMenuFor?: undefined }
  | { useContextMenuFor: string; format?: ExportFormat; includeOnly?: undefined };

/**
 * The Global Environments screen driver. The screen is a small webview that draws what the host
 * sends; its prompts, confirmations, file dialogs and notifications are VS Code's own, in the
 * workbench.
 */
export class GlobalEnvironments {
  private lastWriteAt = 0;
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /** The screen's locators. VS Code destroys the webview while its tab is hidden, so the frame is found anew each time. */
  async locators() {
    return buildCommonLocators(await getWebviewByTitle(this.page, PANEL_TITLE)).globalEnvironments;
  }

  private get workbench() {
    return buildCommonLocators(this.page).workbench;
  }

  /** Run an action that writes to the store, once the write before it has settled. */
  private async afterStoreSettles(action: () => Promise<void>): Promise<void> {
    const remaining = this.lastWriteAt + STORE_SETTLE_MS - Date.now();

    if (remaining > 0) {
      await this.page.waitForTimeout(remaining);
    }

    await action();
    this.lastWriteAt = Date.now();
  }

  /**
   * Open the screen from its status bar icon, or bring its tab to the front, and wait until it
   * has drawn the host's state.
   * Resolves to its locators: the ones taken before the tab was hidden point at a webview that is gone.
   */
  async open() {
    // The icon is there once the extension is active, which opening its sidebar sees to
    await openBrunoSidebar(this.page);
    await this.workbench.statusBarItem('Bruno Global Environments').click({ timeout: 15_000 });

    const ui = await this.locators();
    await ui.emptyState().or(ui.list()).waitFor({ timeout: 15_000 });

    return ui;
  }

  /**
   * Close the screen's tab. With unsaved changes the host then asks what to do with them: pass
   * the answer. Resolves to the question it asked, or to nothing when it asked none.
   *
   * An edit is still on its way to the host for a moment after it is typed, and nothing on screen
   * says when it has arrived: let something the host answers (`select`) come between the two.
   */
  async close(answer?: 'Save' | 'Don\'t Save' | 'Cancel'): Promise<string | undefined> {
    await closeEditorTab(this.page, PANEL_TITLE);

    if (!answer) {
      return undefined;
    }

    const { dialog, dialogButton } = this.workbench;
    let question = '';

    await this.afterStoreSettles(async () => {
      await dialog().filter({ hasText: 'Do you want to save the changes' }).waitFor({ timeout: 15_000 });
      question = await dialog().innerText();
      await dialogButton(answer).click();
      await dialog().waitFor({ state: 'hidden', timeout: 15_000 });
    });

    return question;
  }

  private async openContextMenu(name: string): Promise<void> {
    const ui = await this.locators();

    await ui.itemName(name).click({ button: 'right', timeout: 3_000 });
    await this.workbench.contextMenu().waitFor({ timeout: 3_000 });
  }

  /** The entries of an environment row's right-click menu. */
  async readContextMenu(name: string): Promise<string[]> {
    const { contextMenu } = this.workbench;

    await this.openContextMenu(name);

    const entries = await contextMenu().getByRole('menuitem').allInnerTexts();

    await this.page.keyboard.press('Escape');
    await contextMenu().waitFor({ state: 'hidden', timeout: 15_000 });

    return entries.filter(Boolean);
  }

  /** Run an entry of an environment row's right-click menu. What it opens is the caller's to answer. */
  private async pickFromContextMenu(name: string, entry: string): Promise<void> {
    const { contextMenu, contextMenuItem } = this.workbench;

    // A menu can close before its entry is reached, as in the sidebar
    await expect(async () => {
      await this.openContextMenu(name);
      await focusContextMenuItem(this.page, contextMenu(), contextMenuItem(entry));
      await this.page.keyboard.press('Enter');
      await contextMenu().waitFor({ state: 'hidden', timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  }

  /** Show an environment's variables. */
  async select(name: string): Promise<void> {
    const ui = await this.locators();

    await ui.itemName(name).click();
    await ui.selectedItemName(name).waitFor({ timeout: 15_000 });
  }

  /** Open the prompt that asks for a new environment's name, and leave it open. */
  async startCreateFlow(): Promise<void> {
    const ui = await this.locators();

    await ui.create().click();
    await this.workbench.quickInputMessage().filter({ hasText: 'Environment name' }).waitFor({ timeout: 15_000 });
  }

  /** Create an environment; it is selected and active when this resolves. */
  async create(name: string): Promise<void> {
    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      await ui.create().click();
      await answerInputBox(this.page, 'Environment name', name);
      await ui.activeCheckmark(name).waitFor({ timeout: 15_000 });
    });
  }

  async rename(name: string, newName: string): Promise<void> {
    await this.select(name);

    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      await ui.action('rename').click();
      await answerInputBox(this.page, 'Environment name', newName);
      await ui.selectedItemName(newName).waitFor({ timeout: 15_000 });
    });
  }

  /**
   * Copy an environment, from the button over its variables or from its row's right-click menu;
   * the copy is selected when this resolves.
   */
  async copy(name: string, copyName: string, from: 'button' | 'row menu' = 'button'): Promise<void> {
    if (from === 'button') {
      await this.select(name);
    }

    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      if (from === 'button') {
        await ui.action('copy').click();
      } else {
        await this.pickFromContextMenu(name, 'Copy');
      }

      await answerInputBox(this.page, 'New environment name', copyName);
      await ui.selectedItemName(copyName).waitFor({ timeout: 15_000 });
    });
  }

  async activate(name: string): Promise<void> {
    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      // The button shows only while the pointer is on its row
      await ui.item(name).hover();
      await ui.activate(name).click();
      await ui.activeCheckmark(name).waitFor({ timeout: 15_000 });
    });
  }

  /** Delete an environment, or back out of it with `Cancel`. Resolves to the question the host asked. */
  async delete(name: string, answer: 'Delete' | 'Cancel' = 'Delete'): Promise<string> {
    await this.select(name);

    const { dialog, dialogButton } = this.workbench;
    let question = '';

    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      await ui.action('delete').click();
      await dialog().filter({ hasText: `Delete "${name}"?` }).waitFor({ timeout: 15_000 });
      question = await dialog().innerText();
      await dialogButton(answer).click();
      await dialog().waitFor({ state: 'hidden', timeout: 15_000 });

      if (answer === 'Delete') {
        await ui.item(name).waitFor({ state: 'detached', timeout: 15_000 });
      }
    });

    return question;
  }

  /** Fill the table's blank row. */
  async addVariable(name: string, value: string): Promise<void> {
    const ui = await this.locators();

    await ui.newVariableName().fill(name);
    await this.setVariableValue(name, value);
  }

  /** Typed key by key: the editor takes a keystroke at once, and text inserted in one go only a moment later. */
  async setVariableValue(name: string, value: string): Promise<void> {
    const ui = await this.locators();

    await ui.variableValue(name).click();
    await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await this.page.keyboard.press('Backspace');
    await this.page.keyboard.type(value);
  }

  async markSecret(name: string): Promise<void> {
    const ui = await this.locators();

    await ui.variableSecret(name).check();
  }

  /** Save the environment shown, by the Save button or by the save shortcut. */
  async save(by: 'button' | 'shortcut' = 'button'): Promise<void> {
    await this.afterStoreSettles(async () => {
      const ui = await this.locators();
      const name = await ui.title().innerText();

      if (by === 'button') {
        await ui.save().click();
      } else {
        await saveFileByKeyboard(this.page);
      }

      await ui.unsavedMark(name).waitFor({ state: 'hidden', timeout: 15_000 });
    });
  }

  /** Pick a file in the import dialog. What the import made of it is the spec's to check. */
  async importFile(filePath: string): Promise<void> {
    await this.afterStoreSettles(async () => {
      const ui = await this.locators();

      await ui.import().or(ui.importFromEmptyState()).click();
      await answerFileDialog(this.page, filePath, 'file');
    });
  }

  /**
   * Export into `directory`: every environment, `includeOnly` the ones named, or the one whose
   * row's right-click menu is used (`useContextMenuFor`). `format` answers the question the host asks
   * when more than one is exported.
   */
  async export(
    directory: string,
    { includeOnly, format, useContextMenuFor }: ExportOptions = {}
  ): Promise<void> {
    const ui = await this.locators();
    const { notificationToasts, quickInput, quickPickItem, quickPickToggleAll } = this.workbench;

    // An export's notification stays until it is dismissed
    await runCommand(this.page, 'Notifications: Clear All Notifications');
    // Wait for any previous notifications to disappear
    await notificationToasts().first().waitFor({ state: 'hidden', timeout: 15_000 });

    const shownEnvironment = await ui.title().innerText();

    // With two windows running side by side the picker can close as soon as it opens: it is opened until it stays
    await expect(async () => {
      if (useContextMenuFor) {
        await this.pickFromContextMenu(useContextMenuFor, 'Export');
      } else {
        await ui.export().click({ timeout: 3_000 });
      }

      await quickInput().filter({ hasText: 'Export Environments' }).waitFor({ timeout: 3_000 });
      await quickPickItem(shownEnvironment).waitFor({ timeout: 3_000 });
    }).toPass({ timeout: 20_000 });

    // From a row's menu only that environment starts ticked, otherwise every one
    if (includeOnly) {
      await quickPickToggleAll().click({ timeout: 15_000 });

      for (const name of includeOnly) {
        await quickPickItem(name).click({ timeout: 15_000 });
      }
    }

    await this.page.keyboard.press('Enter');

    if (format) {
      await pickQuickItem(this.page, format);
    }

    await answerFileDialog(this.page, directory, 'directory');
  }
}
