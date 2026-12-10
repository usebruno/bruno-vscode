import { expect, type Page } from '@playwright/test';
import type { Workspace } from '../../e2e-helper';
import { closeAllEditors, collapseCollection, openBrunoSidebar, openCollectionSettings, openRequest } from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';
import { TEST_SERVER_LOCAL_URL } from '../../utils/urls';

export const desc = 'Collapsed collections stay collapsed when tabs close or another collection is clicked';

export const workspace: Workspace = {
  collections: [
    {
      name: 'collection-a',
      format: 'yml',
      requests: [{ name: 'request-a', url: `${TEST_SERVER_LOCAL_URL}/ping`, type: 'HTTP', method: 'GET' }],
    },
    {
      name: 'collection-b',
      format: 'yml',
      requests: [{ name: 'request-b', url: `${TEST_SERVER_LOCAL_URL}/ping`, type: 'HTTP', method: 'GET' }],
    },
  ],
};

// Close All Tabs leaves the collapsed collections collapsed
async function verifyCloseAllKeepsCollectionsCollapsed(page: Page) {
  const sidebar = await openBrunoSidebar(page);
  const { sidebar: rows } = buildCommonLocators(sidebar);

  await openRequest(page, sidebar, 'collection-a', 'request-a');
  await openRequest(page, sidebar, 'collection-b', 'request-b');
  await collapseCollection(sidebar, 'collection-a');
  await collapseCollection(sidebar, 'collection-b');

  await closeAllEditors(page);

  await expect(rows.collectionName('collection-a')).toHaveAttribute('aria-expanded', 'false');
  await expect(rows.collectionName('collection-b')).toHaveAttribute('aria-expanded', 'false');
}

// Clicking another collection expands only that one, not the active request's collapsed collection
async function verifyCollectionClickKeepsOthersCollapsed(page: Page) {
  const sidebar = await openBrunoSidebar(page);
  const { sidebar: rows } = buildCommonLocators(sidebar);

  await openRequest(page, sidebar, 'collection-a', 'request-a');
  await collapseCollection(sidebar, 'collection-a');

  await openCollectionSettings(sidebar, 'collection-b');

  await expect(rows.collectionName('collection-a')).toHaveAttribute('aria-expanded', 'false');
}

export async function run(page: Page) {
  await verifyCollectionClickKeepsOthersCollapsed(page);
  await verifyCloseAllKeepsCollectionsCollapsed(page);
}
