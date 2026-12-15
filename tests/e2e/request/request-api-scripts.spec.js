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
    runCommand,
} from '../utils/page/actions';
import { activeEditor, getWebviewFrame } from '../utils/page/webviews';
import { buildCommonLocators } from '../utils/page/locators';
import { verifyResponsePane } from '../utils/page/assertions';
import { TEST_SERVER_LOCAL_URL } from '../utils/urls';

const FIXTURE_PATH = path.resolve(__dirname, 'fixtures/api-scripts-collection.yml');

test.describe('Request API Scripts', () => {
    for (const sandboxMode of ['developer', 'safe']) {
        test(`Verify the listed api scripts supported in Bruno extension app [${sandboxMode}]`, async ({ page, tmpDir }) => {
            const collectionName = 'API Scripts collection';
            const folderName = 'api script folder';
            const requestName = 'ping';
            const requestUrl = `${TEST_SERVER_LOCAL_URL}/raw-body/:id?from=fixture`;
            const { sidebar } = await createSetup({ collections: [FIXTURE_PATH] }, page, tmpDir);

            await expandCollection(sidebar, collectionName);
            await expandFolder(sidebar, folderName);
            await sidebar.clickRequest(collectionName, requestName);
            await editorLocators(page).sandboxMode.selector().click();
            await editorLocators(page).sandboxMode.option(sandboxMode).click();
            await sendRequestByName(page, requestName);

            const logs = await test.step("Open the logframe", async () => {
                await runCommand(page, 'Bruno Logs: Focus on Logs View');
                const logsFrame = await getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
                return buildCommonLocators(logsFrame).logs.container();
            });

            await test.step("Verify req.getUrl() returns the correct url at collection, folder, and request levels", async () => {
                await expect(logs).toContainText(`[collection] ${requestUrl}`);
                await expect(logs).toContainText(`[folder] ${requestUrl}`);
                await expect(logs).toContainText(`[request] ${requestUrl}`);
            });

            await test.step("Verify req.getHost() returns the correct host at collection, folder, and request levels", async () => {
                const expectedHost = new URL(TEST_SERVER_LOCAL_URL).hostname;

                await expect(logs).toContainText(`[collection-host] ${expectedHost}`);
                await expect(logs).toContainText(`[folder-host] ${expectedHost}`);
                await expect(logs).toContainText(`[request-host] ${expectedHost}`);
            });

            await test.step("Verify req.getPath() returns the correct path at collection, folder, and request levels", async () => {
                const expectedPath = '/raw-body/42';

                await expect(logs).toContainText(`[collection-path] ${expectedPath}`);
                await expect(logs).toContainText(`[folder-path] ${expectedPath}`);
                await expect(logs).toContainText(`[request-path] ${expectedPath}`);
            });

            await test.step("Verify req.getQueryString() returns the query string at collection, folder, and request levels", async () => {
                const expectedQuery = new URL(requestUrl).search.slice(1);

                await expect(logs).toContainText(`[collection-query] ${expectedQuery}`);
                await expect(logs).toContainText(`[folder-query] ${expectedQuery}`);
                await expect(logs).toContainText(`[request-query] ${expectedQuery}`);
            });

            await test.step("Verify req.getPathParams() returns the path params at collection, folder, and request levels", async () => {
                const expectedParams = JSON.stringify([{ name: 'id', value: '42', type: 'path' }]);

                await expect(logs).toContainText(`[collection-params] ${expectedParams}`);
                await expect(logs).toContainText(`[folder-params] ${expectedParams}`);
                await expect(logs).toContainText(`[request-params] ${expectedParams}`);
            });

            await test.step("Verify req.getMethod() returns the request method at collection, folder, and request levels", async () => {
                const expectedMethod = 'GET';

                await expect(logs).toContainText(`[collection-method] ${expectedMethod}`);
                await expect(logs).toContainText(`[folder-method] ${expectedMethod}`);
                await expect(logs).toContainText(`[request-method] ${expectedMethod}`);
            });

            await test.step("Verify req.getName() returns the request name at collection, folder, and request levels", async () => {
                const expectedName = requestName;

                await expect(logs).toContainText(`[collection-name] ${expectedName}`);
                await expect(logs).toContainText(`[folder-name] ${expectedName}`);
                await expect(logs).toContainText(`[request-name] ${expectedName}`);
            });

            await test.step("Verify req.getTags() returns the request tags at collection, folder, and request levels", async () => {
                const expectedTags = JSON.stringify(['smoke', 'fixture']);

                await expect(logs).toContainText(`[collection-tags] ${expectedTags}`);
                await expect(logs).toContainText(`[folder-tags] ${expectedTags}`);
                await expect(logs).toContainText(`[request-tags] ${expectedTags}`);
            });

            await test.step("Verify req.getHeaders() returns the request headers at collection, folder, and request levels", async () => {
                const expectedHeaders = JSON.stringify({
                    'x-collection-header': 'from-collection',
                    'x-folder-header': 'from-folder',
                    'x-fixture': 'from-fixture',
                    'x-trace-id': 'trace-42',
                });

                await expect(logs).toContainText(`[collection-headers] ${expectedHeaders}`);
                await expect(logs).toContainText(`[folder-headers] ${expectedHeaders}`);
                await expect(logs).toContainText(`[request-headers] ${expectedHeaders}`);
            });

            await test.step("Verify req.getHeader(name) returns the value of the named header at collection, folder, and request levels", async () => {
                const collectionHeaderName = 'x-collection-header';
                const folderHeaderName = 'x-folder-header';
                const requestHeaderName = 'x-fixture';
                const collectionExpectedValue = 'from-collection';
                const folderExpectedValue = 'from-folder';
                const requestExpectedValue = 'from-fixture';

                await expect(logs).toContainText(`[collection-header] ${collectionHeaderName} ${collectionExpectedValue}`);
                await expect(logs).toContainText(`[folder-header] ${folderHeaderName} ${folderExpectedValue}`);
                await expect(logs).toContainText(`[request-header] ${requestHeaderName} ${requestExpectedValue}`);
            });

            await test.step("Verify req.getExecutionMode() returns the execution mode at collection, folder, and request levels", async () => {
                const expectedExecutionMode = 'standalone';

                await expect(logs).toContainText(`[collection-execution-mode] ${expectedExecutionMode}`);
                await expect(logs).toContainText(`[folder-execution-mode] ${expectedExecutionMode}`);
                await expect(logs).toContainText(`[request-execution-mode] ${expectedExecutionMode}`);
            });

            await test.step("Verify req.headerList.get(name) returns the header value at collection, folder, and request levels", async () => {
                const collectionHeaderName = 'X-Collection-Header';
                const folderHeaderName = 'X-Folder-Header';
                const requestHeaderName = 'X-Fixture';
                const expectedCollectionValue = 'from-collection';
                const folderExpectedValue = 'from-folder';
                const requestExpectedValue = 'from-fixture';

                await expect(logs).toContainText(`[collection-header-list] ${collectionHeaderName} ${expectedCollectionValue}`);
                await expect(logs).toContainText(`[folder-header-list] ${folderHeaderName} ${folderExpectedValue}`);
                await expect(logs).toContainText(`[request-header-list] ${requestHeaderName} ${requestExpectedValue}`);
            });

            await test.step("Verify req.headerList.one(name) returns the stored header entry at collection, folder, and request levels", async () => {
                await expect(logs).toContainText('[collection-header-one] x-collection-header from-collection');
                await expect(logs).toContainText('[folder-header-one] x-folder-header from-folder');
                await expect(logs).toContainText('[request-header-one] x-fixture from-fixture');
            });

            await test.step("Verify req.headerList.all() returns every header at collection, folder, and request levels", async () => {
                const expectedKeys = JSON.stringify(['x-collection-header', 'x-fixture', 'x-folder-header', 'x-trace-id']);

                await expect(logs).toContainText(`[collection-header-all] ${expectedKeys}`);
                await expect(logs).toContainText(`[folder-header-all] ${expectedKeys}`);
                await expect(logs).toContainText(`[request-header-all] ${expectedKeys}`);
            });

            await test.step("Verify req.headerList.count() returns the number of headers at collection, folder, and request levels", async () => {
                const expectedCount = '4';

                await expect(logs).toContainText(`[collection-header-count] ${expectedCount}`);
                await expect(logs).toContainText(`[folder-header-count] ${expectedCount}`);
                await expect(logs).toContainText(`[request-header-count] ${expectedCount}`);
            });

            await test.step("Close logs panel", async () => {
                await runCommand(page, 'View: Close Panel');
            });

            await test.step("Verify req.setHeader(name, value) sends the header the script sets", async () => {
                await sidebar.clickRequest(collectionName, 'set-header');
                await sendRequest(activeEditor(page), 200);
                await verifyResponsePane(page, 'set-header', { tab: 'Response' }, { contains: ['x-set-by-req', 'from-set-header'] });
            });

            await test.step('Verify req.setUrl() updates the request url', async () => {
                const updatedUrl = `${TEST_SERVER_LOCAL_URL}/ping`;

                await sidebar.clickRequest(collectionName, 'set-url');
                await sendRequest(activeEditor(page), 200);
                await verifyResponsePane(page, 'set-url', { tab: 'Response' }, { contains: ['pong'] });
                await openResponseTab(page, 'set-url', { tab: 'Timeline', section: 'Request' });

                await expect(buildCommonLocators(activeEditor(page)).timeline.lastItem()).toContainText(updatedUrl);
            });

            await test.step('Verify req.setMethod() changes the request method', async () => {
                const updatedMethod = 'POST';
                const rawBodyUrl = `${TEST_SERVER_LOCAL_URL}/raw-body`;

                await sidebar.clickRequest(collectionName, 'set-method');
                await sendRequest(activeEditor(page), 200);
                await openResponseTab(page, 'set-method', { tab: 'Timeline', section: 'Request' });

                await expect(buildCommonLocators(activeEditor(page)).timeline.lastItem()).toContainText(`${updatedMethod}${rawBodyUrl}`);
            });

            await test.step('Verify req.setHeaders(headers) adds new headers and overwrites matching ones', async () => {
                await sidebar.clickRequest(collectionName, 'set-headers');
                await sendRequest(activeEditor(page), 200);
                await verifyResponsePane(
                    page,
                    'set-headers',
                    { tab: 'Timeline', section: 'Request' },
                    {
                        contains: ['x-batch-one', 'from-batch-one', 'x-batch-two', 'from-batch-two', 'overridden-by-set-headers']
                    }
                );
            });

            await test.step('Verify req.deleteHeader(name) removes the named request header', async () => {
                await sidebar.clickRequest(collectionName, 'delete-header');
                await sendRequest(activeEditor(page), 200);
                await openResponseTab(page, 'delete-header', { tab: 'Timeline', section: 'Request' });
                const deleteHeaderTimeline = editorLocators(page).timeline.panel(editorLocators(page).timeline.lastItem(), 'Request');
                await expect(deleteHeaderTimeline).not.toContainText('x-delete-me');
                await expect(deleteHeaderTimeline).not.toContainText('remove-me');
            });

            await test.step('Verify req.deleteHeaders(names) removes the specified request headers', async () => {
                // same request used for req.deleteHeader(name) and req.deleteHeaders(names) so it utilizes the same timeline item
                const deleteHeaderTimeline = editorLocators(page).timeline.panel(editorLocators(page).timeline.lastItem(), 'Request');
                await expect(deleteHeaderTimeline).not.toContainText('x-delete-one');
                await expect(deleteHeaderTimeline).not.toContainText('remove-one');
                await expect(deleteHeaderTimeline).not.toContainText('x-delete-two');
                await expect(deleteHeaderTimeline).not.toContainText('remove-two');
            });

            await test.step('Verify req.getBody(options) returns the parsed body by default and the raw body with raw: true', async () => {
                await sidebar.clickRequest(collectionName, 'get-body');
                await sendRequest(activeEditor(page), 200);

                const bodyLogs = await test.step('Open the logframe', async () => {
                    await runCommand(page, 'Bruno Logs: Focus on Logs View');
                    const logsFrame = await getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
                    return buildCommonLocators(logsFrame).logs.container();
                });
                await expect(bodyLogs).toContainText('[getBody-raw] { "name": "bruno", "id": 1 }');
                await runCommand(page, 'View: Close Panel');
            });

            await test.step('Verify req.setBody(body) replaces the request body with the object passed', async () => {
                await sidebar.clickRequest(collectionName, 'set-body');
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
            });

            await test.step('Verify req.setTimeout(milliseconds) fails the request when the response is slower', async () => {
                await sendRequestByName(page, 'set-timeout');
                await expect(editorLocators(page).responsePane()).toContainText(/timeout/i);
            });

            await test.step('Verify req.getTimeout() returns the timeout set by the script', async () => {
                const timeoutLogs = await test.step('Open the logframe', async () => {
                    await runCommand(page, 'Bruno Logs: Focus on Logs View');
                    const logsFrame = await getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
                    return buildCommonLocators(logsFrame).logs.container();
                });
                await expect(timeoutLogs).toContainText('[getTimeout] 500');
                await runCommand(page, 'View: Close Panel');
            });

            if (sandboxMode === 'developer') {
                await test.step('Verify req.onFail(callback) runs the callback with the error when the request fails', async () => {
                    await sendRequestByName(page, 'on-fail');
                    await expect(editorLocators(page).responsePane()).toContainText(/timeout/i);

                    const onFailLogs = await test.step('Open the logframe', async () => {
                        await runCommand(page, 'Bruno Logs: Focus on Logs View');
                        const logsFrame = await getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
                        return buildCommonLocators(logsFrame).logs.container();
                    });
                    await expect(onFailLogs).toContainText(/\[onFail\] .*timeout/i);
                    await runCommand(page, 'View: Close Panel');
                });
            }

            await test.step('Verify req.disableParsingResponseJson() keeps the JSON response body as a raw string', async () => {
                await sidebar.clickRequest(collectionName, 'disable-parsing-response-json');
                await sendRequest(activeEditor(page), 200);

                const disableParseLogs = await test.step('Open the logframe', async () => {
                    await runCommand(page, 'Bruno Logs: Focus on Logs View');
                    const logsFrame = await getWebviewFrame(page, (frame) => buildCommonLocators(frame).logs.container());
                    return buildCommonLocators(logsFrame).logs.container();
                });

                await expect(disableParseLogs).toContainText('[disableParsingResponseJson] string');
                await runCommand(page, 'View: Close Panel');
            });
        });
    }

});
