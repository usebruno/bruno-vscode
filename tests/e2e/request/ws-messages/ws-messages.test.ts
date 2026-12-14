import * as fs from 'node:fs';
import * as path from 'node:path';
import { createSetup, type Workspace } from '../../e2e-helper';
import { expect, test } from '../../utils/fixtures';
import {
  addWsMessage,
  closeAllEditors,
  deleteWsMessage,
  editorLocators,
  openRequestEditor,
  renameWsMessage,
  saveRequest,
  selectWsMessage,
  sendWsMessage,
  setCodeMirrorValue,
  setWsMessage,
  takeScreenshot
} from '../../utils/page/actions';
import { WS_SERVER_URL } from '../../utils/urls';

// The server echoes each message, so payloads are numbers no other reply (e.g. the welcome) contains.
const FIRST_MESSAGE = '424242';
const SECOND_MESSAGE = '737373';
const RENAMED_MESSAGE = 'renamed message';
const CHANGED_PATH = '/changed';

const workspace: Workspace = {
  collections: [
    {
      name: 'ws-messages-bru',
      format: 'bru',
      requests: [{ name: 'bru-ws', url: WS_SERVER_URL, type: 'WebSocket', method: 'GET' }]
    },
    {
      name: 'ws-messages-yml',
      format: 'yml',
      requests: [{ name: 'yml-ws', url: WS_SERVER_URL, type: 'WebSocket', method: 'GET' }]
    }
  ]
};

test('WebSocket messages: add, send each, send the selected one, save', async ({ page, tmpDir }) => {
  const { ctx } = await createSetup(workspace, page, tmpDir);

  for (const name of ctx.collections) {
    const { format, location } = ctx.getCollection(name);
    const request = `${format}-ws`;
    const { ws, toast } = editorLocators(page);

    await test.step(`${format.toUpperCase()} collection`, async () => {
      await test.step("Verify Add Message adds a message of its own", async () => {
        // Add Message appends a message named after its position.
        await openRequestEditor(page, request);
        await addWsMessage(page);

        await expect(ws.messages()).toHaveCount(2);
        await expect(ws.messageLabel(1)).toHaveText('message 2');

        await setWsMessage(page, 0, FIRST_MESSAGE);
        await setWsMessage(page, 1, SECOND_MESSAGE);
      });

      await test.step("Verify a message's Send sends only that message", async () => {
        // A message's Send sends only that message over the open connection.
        await ws.connectButton().click();
        await expect(ws.connectionStatusStrip()).toBeVisible();

        await sendWsMessage(page, 1);
        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(1);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(0);

        await sendWsMessage(page, 0);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(1);
        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(1);
      });

      await test.step("Verify a message can be renamed and deleted", async () => {
        // Double-clicking a label renames the message; Delete removes only that message.
        await addWsMessage(page);
        await addWsMessage(page);
        await renameWsMessage(page, 3, RENAMED_MESSAGE);
        await expect(ws.messageLabel(3)).toHaveText(RENAMED_MESSAGE);

        await deleteWsMessage(page, 2);
        await expect(ws.messages()).toHaveCount(3);
        await expect(ws.messageLabel(1)).toHaveText('message 2');
        await expect(ws.messageLabel(2)).toHaveText(RENAMED_MESSAGE);

        // Cleanup
        await deleteWsMessage(page, 2);
        await expect(ws.messages()).toHaveCount(2);
      });

      await test.step("Verify Prettify All formats the messages", async () => {
        // Prettify All reformats every JSON message, or reports nothing to prettify.
        await setWsMessage(page, 0, `{"id":${FIRST_MESSAGE}}`);
        await ws.prettifyAll().click();
        await expect(ws.messageEditor(0)).toContainText(`"id": ${FIRST_MESSAGE}`);

        await ws.prettifyAll().click();
        await expect(toast('Nothing to prettify')).toBeVisible();
      });

      await test.step("Verify the URL bar sends the selected message", async () => {
        // The URL bar's Send sends only the selected message.
        await selectWsMessage(page, 1);
        await ws.runButton().click();

        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(2);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(1);
      });

      await test.step("Verify editing the URL of a live connection closes it", async () => {
        await expect(ws.connectionStatusStrip()).toBeVisible();
        await setCodeMirrorValue(page, ws.urlEditor(), `${WS_SERVER_URL}${CHANGED_PATH}`);

        await expect(ws.connectionStatusStrip()).toBeHidden();
        await expect(ws.connectButton()).toBeVisible();
      });

      await test.step("Verify messages are saved with the request", async () => {
        await saveRequest(page);

        // The save toast can precede the write, so poll the file.
        const readRequestFile = () => fs.readFileSync(path.join(location, name, `${request}.${format}`), 'utf8');
        await expect.poll(readRequestFile).toContain(FIRST_MESSAGE);
        await expect.poll(readRequestFile).toContain(SECOND_MESSAGE);
        await expect.poll(readRequestFile).toContain('message 2');

        await closeAllEditors(page);
        await openRequestEditor(page, request);

        await expect(ws.messages()).toHaveCount(2);
        await expect(ws.messageLabel(1)).toHaveText('message 2');
        // The saved selection (the second message) is restored, not the default (the first).
        await expect(ws.message(1)).not.toHaveClass(/disabled/);
        await expect(ws.message(0)).toHaveClass(/disabled/);
      });
    });
  }

  await takeScreenshot(page, test);
});
