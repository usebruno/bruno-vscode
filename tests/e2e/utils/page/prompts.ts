import * as path from 'path';
import { Locator, Page, expect } from '@playwright/test';
import { buildCommonLocators } from './locators';

/**
 * VS Code's own prompts, which the host opens for the sidebar and for the light screens: the
 * input box, the quick pick and the simple file dialog. They are one reused widget in the
 * workbench, not part of any webview.
 */

const quickInputBox = (page: Page): Locator => buildCommonLocators(page).workbench.quickInputBox();

/**
 * Type into the input box asking `prompt` and accept it. VS Code reuses one
 * widget for every quick input, so the previous prompt's box is still on
 * screen for a moment; waiting for the prompt text keeps the answer out of it.
 */
export async function answerInputBox(page: Page, prompt: string, text: string): Promise<void> {
  // The prompt is the widget's message line; the input itself carries no text to match.
  await buildCommonLocators(page).workbench.quickInputMessage().filter({ hasText: prompt }).waitFor({ timeout: 15_000 });
  await quickInputBox(page).fill(text);
  await page.keyboard.press('Enter');
}

/** Click the quick pick entry whose text contains `label`. */
export async function pickQuickItem(page: Page, label: string): Promise<void> {
  const item = page.locator('.quick-input-list .monaco-list-row').filter({ hasText: label, visible: true }).first();
  await item.waitFor({ state: 'visible', timeout: 15_000 });
  await item.click({ timeout: 15_000 });
}

/**
 * Answer VS Code's simple file dialog with a path. A directory gets a trailing
 * separator, which accepts it. The box is left as it is afterwards: the
 * command may move straight on to another quick input in the same widget.
 */
export async function answerFileDialog(page: Page, target: string | undefined, kind: 'file' | 'directory'): Promise<void> {
  const box = quickInputBox(page);
  await box.waitFor({ state: 'visible', timeout: 15_000 });
  // The widget is reused from the previous prompt, and the dialog fills in its
  // starting folder (which ends in a separator) a moment after opening. Text typed
  // before that is taken as relative to that folder, so wait for it.
  await expect(box).toHaveValue(/[\\/]$/);
  await page.locator('.quick-input-list .monaco-list-row').first().waitFor({ timeout: 15_000 });

  if (target === undefined) {
    await page.keyboard.press('Enter');

    return;
  }

  const value = kind === 'directory' ? target + path.sep : target;
  // The dialog moves its listing to the typed path on its own time, and Enter pressed before that
  // move is done only completes it, leaving the dialog open. So the answer is repeated until the
  // dialog is gone: hidden, or taken over by the next prompt, whose box no longer holds the path.
  // The dialog may rewrite the case of what was typed (a Windows drive letter), so case is ignored.
  const isDialogGone = (typed: string) => {
    const input = document.querySelector<HTMLInputElement>('.quick-input-widget .quick-input-box input');

    return !input?.offsetParent || input.value.toLowerCase() !== typed.toLowerCase();
  };

  let pressed = false;

  await expect(async () => {
    // An Enter can be taken after the wait below gave up, and the box then belongs to the next prompt.
    if (pressed && await page.evaluate(isDialogGone, value)) {
      return;
    }

    await box.fill(value, { timeout: 5_000 });
    await expect(box).toHaveValue(value);

    if (kind === 'file') {
      await page.locator('.quick-input-list .monaco-list-row')
        .filter({ hasText: path.basename(target) })
        .first()
        .waitFor({ timeout: 10_000 });
    }

    await page.keyboard.press('Enter');
    pressed = true;
    await page.waitForFunction(isDialogGone, value, { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}
