import { expect, type Page } from '@playwright/test';
import type { Workspace } from '../../e2e-helper';
import {
  editorLocators,
  openTab,
  reloadWindow,
  setSettings,
} from '../../utils/page/actions';
import { TEST_SERVER_LOCAL_URL } from '../../utils/urls';

export const desc = 'Tags saved on a request are shown in its Settings tab after the window is reloaded';

const TAG = 'smoke';

export const workspace: Workspace = {
  collections: [
    {
      name: 'collection-1',
      format: 'yml',
      requests: [
        { name: 'request-1', url: `${TEST_SERVER_LOCAL_URL}/ping`, type: 'HTTP', method: 'GET' },
      ],
    },
  ],
};

async function verifyRequestLevelTags(page: Page) {
  await setSettings(page, 'request-1', { tags: [TAG] });

  await reloadWindow(page);

  await openTab(page, 'request-1', 'Settings');
  await expect(editorLocators(page).runner.tagChipButton(TAG)).toBeVisible();
}

export async function run(page: Page) {
  await verifyRequestLevelTags(page);
}
