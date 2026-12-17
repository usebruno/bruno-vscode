import * as path from 'node:path';
import { test, expect } from '../utils/fixtures';
import { createSetup } from '../e2e-helper';
import {
    expandCollection,
    expandFolder,
    openResponseTab,
    sendRequest,
    editorLocators,
    sendRequestByName,
    setSandboxMode,
    clearResponse,
    runCommand,
} from '../utils/page/actions';
import { activeEditor, getWebviewFrame } from '../utils/page/webviews';
import { buildCommonLocators } from '../utils/page/locators';
import { verifyResponsePane } from '../utils/page/assertions';
import { TEST_SERVER_LOCAL_URL } from '../utils/urls';

async function verifySetHeader(page, sidebar, collectionName) {
    await sidebar.clickRequest(collectionName, 'set-header');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await verifyResponsePane(
        page,
        'set-header',
        { tab: 'Response' },
        { contains: ['x-set-by-req', 'from-set-header'] }
    );
}

async function verifySetUrl(page, sidebar, collectionName) {
    const updatedUrl = `${TEST_SERVER_LOCAL_URL}/ping`;

    await sidebar.clickRequest(collectionName, 'set-url');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await verifyResponsePane(page, 'set-url', { tab: 'Response' }, { contains: ['pong'] });
    await openResponseTab(page, 'set-url', { tab: 'Timeline', section: 'Request' });
    await expect(buildCommonLocators(activeEditor(page)).timeline.lastItem()).toContainText(updatedUrl);
}

async function verifySetMethod(page, sidebar, collectionName) {
    const updatedMethod = 'POST';
    const rawBodyUrl = `${TEST_SERVER_LOCAL_URL}/raw-body`;

    await sidebar.clickRequest(collectionName, 'set-method');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await openResponseTab(page, 'set-method', { tab: 'Timeline', section: 'Request' });
    await expect(buildCommonLocators(activeEditor(page)).timeline.lastItem()).toContainText(`${updatedMethod}${rawBodyUrl}`);
}

async function verifySetHeaders(page, sidebar, collectionName) {
    await sidebar.clickRequest(collectionName, 'set-headers');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await verifyResponsePane(
        page,
        'set-headers',
        { tab: 'Timeline', section: 'Request' },
        {
            contains: [
                'x-batch-one',
                'from-batch-one',
                'x-batch-two',
                'from-batch-two',
                'overridden-by-set-headers',
            ],
        }
    );
}

async function verifyDeleteHeader(page, sidebar, collectionName) {
    await sidebar.clickRequest(collectionName, 'delete-header');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await openResponseTab(page, 'delete-header', { tab: 'Timeline', section: 'Request' });

    const timeline = editorLocators(page).timeline.panel(editorLocators(page).timeline.lastItem(), 'Request');
    await expect(timeline).not.toContainText('x-delete-me');
    await expect(timeline).not.toContainText('remove-me');
}

async function verifyDeleteHeaders(page) {
    // Reuses the delete-header request's timeline item.
    const timeline = editorLocators(page).timeline.panel(editorLocators(page).timeline.lastItem(), 'Request');
    await expect(timeline).not.toContainText('x-delete-one');
    await expect(timeline).not.toContainText('remove-one');
    await expect(timeline).not.toContainText('x-delete-two');
    await expect(timeline).not.toContainText('remove-two');
}

async function verifySetBody(page, sidebar, collectionName) {
    await sidebar.clickRequest(collectionName, 'set-body');
    await clearResponse(activeEditor(page));
    await sendRequest(activeEditor(page), 200);
    await verifyResponsePane(
        page,
        'set-body',
        { tab: 'Response' },
        {
            contains: ['username', 'bruno-user', 'password', 'bruno-pass', 'requestedAt'],
            notContains: ['original-body'],
        }
    );
}

async function verifySetTimeout(page, sidebar, collectionName) {
    await sidebar.clickRequest(collectionName, 'set-timeout');
    await clearResponse(activeEditor(page));
    await sendRequestByName(page, 'set-timeout');
    await expect(editorLocators(page).responsePane()).toContainText(/timeout/i);
}

async function verifyScopedLogs(logs, suffix, expected) {
    await expect(logs).toContainText(`[collection${suffix}] ${expected}`);
    await expect(logs).toContainText(`[folder${suffix}] ${expected}`);
    await expect(logs).toContainText(`[request${suffix}] ${expected}`);
}

async function verifyGetHeader(logs) {
    await expect(logs).toContainText('[collection-header] x-collection-header from-collection');
    await expect(logs).toContainText('[folder-header] x-folder-header from-folder');
    await expect(logs).toContainText('[request-header] x-fixture from-fixture');
}

async function verifyHeaderListGet(logs) {
    await expect(logs).toContainText('[collection-header-list] X-Collection-Header from-collection');
    await expect(logs).toContainText('[folder-header-list] X-Folder-Header from-folder');
    await expect(logs).toContainText('[request-header-list] X-Fixture from-fixture');
}

async function verifyHeaderListOne(logs) {
    await expect(logs).toContainText('[collection-header-one] x-collection-header from-collection');
    await expect(logs).toContainText('[folder-header-one] x-folder-header from-folder');
    await expect(logs).toContainText('[request-header-one] x-fixture from-fixture');
}

async function clearLogsAndCloseTabs(page, logsFrame) {
    await buildCommonLocators(logsFrame).logs.clearButton().click();
    await runCommand(page, 'View: Close Panel');
    await runCommand(page, 'View: Close All Editors');
}

test.describe('Request API Scripts', () => {
    test('Verify request API scripts', async ({ page, tmpDir }) => {
        const collectionName = 'API Scripts collection';
        const folderName = 'api script folder';
        const requestName = 'ping';
        const requestUrl = `${TEST_SERVER_LOCAL_URL}/raw-body/:id?from=fixture`;
        const expectedHost = new URL(TEST_SERVER_LOCAL_URL).hostname;
        const expectedQuery = new URL(requestUrl).search.slice(1);
        const expectedParams = JSON.stringify([{ name: 'id', value: '42', type: 'path' }]);
        const expectedTags = JSON.stringify(['smoke', 'fixture']);
        const expectedHeaders = JSON.stringify({
            'x-collection-header': 'from-collection',
            'x-folder-header': 'from-folder',
            'x-fixture': 'from-fixture',
            'x-trace-id': 'trace-42',
        });
        const expectedHeaderKeys = JSON.stringify(['x-collection-header', 'x-fixture', 'x-folder-header', 'x-trace-id']);

        const { sidebar } = await createSetup(
            { collections: [path.resolve(__dirname, 'fixtures/api-scripts-collection.yml')] },
            page,
            tmpDir
        );

        for (const sandboxMode of ['developer', 'safe']) {
            await expandCollection(sidebar, collectionName);
            await expandFolder(sidebar, folderName);
            await sidebar.clickRequest(collectionName, requestName);
            await setSandboxMode(page, sandboxMode);
            await sendRequest(activeEditor(page), 404);

            await test.step('req.setHeader()', () => verifySetHeader(page, sidebar, collectionName));
            await test.step('req.setUrl()', () => verifySetUrl(page, sidebar, collectionName));
            await test.step('req.setMethod()', () => verifySetMethod(page, sidebar, collectionName));
            await test.step('req.setHeaders()', () => verifySetHeaders(page, sidebar, collectionName));
            await test.step('req.deleteHeader()', () => verifyDeleteHeader(page, sidebar, collectionName));
            await test.step('req.deleteHeaders()', () => verifyDeleteHeaders(page));

            await sidebar.clickRequest(collectionName, 'get-body');
            await clearResponse(activeEditor(page));
            await sendRequest(activeEditor(page), 200);

            await test.step('req.setBody()', () => verifySetBody(page, sidebar, collectionName));
            await test.step('req.setTimeout()', () => verifySetTimeout(page, sidebar, collectionName));

            if (sandboxMode === 'developer') {
                await sidebar.clickRequest(collectionName, 'on-fail');
                await clearResponse(activeEditor(page));
                await sendRequestByName(page, 'on-fail');
                await expect(editorLocators(page).responsePane()).toContainText(/timeout/i);
            }

            await sidebar.clickRequest(collectionName, 'disable-parsing-response-json');
            await clearResponse(activeEditor(page));
            await sendRequest(activeEditor(page), 200);

            const logsFrame = await test.step('Open logs', async () => {
                await runCommand(page, 'Bruno Logs: Focus on Logs View');
                return getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
            });
            const logs = buildCommonLocators(logsFrame).logs.container();

            await test.step('req.getUrl()', () => verifyScopedLogs(logs, '', requestUrl));
            await test.step('req.getHost()', () => verifyScopedLogs(logs, '-host', expectedHost));
            await test.step('req.getPath()', () => verifyScopedLogs(logs, '-path', '/raw-body/42'));
            await test.step('req.getQueryString()', () => verifyScopedLogs(logs, '-query', expectedQuery));
            await test.step('req.getPathParams()', () => verifyScopedLogs(logs, '-params', expectedParams));
            await test.step('req.getMethod()', () => verifyScopedLogs(logs, '-method', 'GET'));
            await test.step('req.getName()', () => verifyScopedLogs(logs, '-name', requestName));
            await test.step('req.getTags()', () => verifyScopedLogs(logs, '-tags', expectedTags));
            await test.step('req.getHeaders()', () => verifyScopedLogs(logs, '-headers', expectedHeaders));
            await test.step('req.getHeader()', () => verifyGetHeader(logs));
            await test.step('req.getExecutionMode()', () => verifyScopedLogs(logs, '-execution-mode', 'standalone'));
            await test.step('req.headerList.get()', () => verifyHeaderListGet(logs));
            await test.step('req.headerList.one()', () => verifyHeaderListOne(logs));
            await test.step('req.headerList.all()', () => verifyScopedLogs(logs, '-header-all', expectedHeaderKeys));
            await test.step('req.headerList.count()', () => verifyScopedLogs(logs, '-header-count', '4'));

            await test.step('req.getBody()', async () => {
                await expect(logs).toContainText('[getBody-raw] { "name": "bruno", "id": 1 }');
            });

            await test.step('req.getTimeout()', async () => {
                await expect(logs).toContainText('[getTimeout] 500');
            });

            if (sandboxMode === 'developer') {
                await test.step('req.onFail()', async () => {
                    await expect(logs).toContainText(/\[onFail\] .*timeout/i);
                });
            }

            await test.step('req.disableParsingResponseJson()', async () => {
                await expect(logs).toContainText('[disableParsingResponseJson] string');
            });

            await test.step(`Cleanup [${sandboxMode}]`, () => clearLogsAndCloseTabs(page, logsFrame));
        }
    });
});
