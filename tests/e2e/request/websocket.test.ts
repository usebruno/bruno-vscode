import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';

import { createSetup, type Setup, type Workspace } from '../e2e-helper';

import { expect, test } from '../utils/fixtures';
import {
  closeAllEditors,
  deleteMessage,
  editorLocators,
  openRequestEditor,
  removeCollection,
  renameMessage,
  saveRequest,
  selectMessage,
  sendMessage,
  setCodeMirrorValue,
  setMessages
} from '../utils/page/actions';
import { WS_SERVER_URL } from '../utils/urls';

// Each collection holds one WebSocket request named after its format.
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

// The server echoes each message, so payloads are numbers no other reply (e.g. the welcome) contains.
const FIRST_MESSAGE = '424242';
const SECOND_MESSAGE = '737373';
const THIRD_MESSAGE = '919191';
const FOURTH_MESSAGE = '585858';
const RENAMED_MESSAGE = 'renamed message';
const CHANGED_PATH = '/changed';

async function verifyMessageEditing(page: Page, setup: Setup) {
  const { ctx } = setup;
  const { ws, messages, toast } = editorLocators(page);

  for (const name of ctx.collections) {
    const { format } = ctx.getCollection(name);
    const request = `${format}-ws`;

    await test.step(`${format.toUpperCase()} collection`, async () => {
      await test.step("Verify Add Message adds a message of its own", async () => {
        // Add Message appends a message named after its position.
        await setMessages(page, request, [FIRST_MESSAGE, SECOND_MESSAGE]);

        await expect(messages.items()).toHaveCount(2);
        await expect(messages.label(1)).toHaveText('message 2');
      });

      await test.step("Verify a message can be renamed and deleted", async () => {
        // Double-clicking a label renames the message; Delete removes only that message.
        await setMessages(page, request, [FIRST_MESSAGE, SECOND_MESSAGE, THIRD_MESSAGE, FOURTH_MESSAGE]);
        await renameMessage(page, 3, RENAMED_MESSAGE);
        await expect(messages.label(3)).toHaveText(RENAMED_MESSAGE);

        await deleteMessage(page, 2);
        await expect(messages.items()).toHaveCount(3);
        await expect(messages.label(1)).toHaveText('message 2');
        await expect(messages.label(2)).toHaveText(RENAMED_MESSAGE);

        // Cleanup
        await deleteMessage(page, 2);
        await expect(messages.items()).toHaveCount(2);
      });

      await test.step("Verify Prettify All formats the messages", async () => {
        // Prettify All reformats every JSON message, or reports nothing to prettify.
        await setMessages(page, request, [`{"id":${FIRST_MESSAGE}}`]);
        await ws.prettifyAll().click();
        await expect(messages.editor(0)).toContainText(`"id": ${FIRST_MESSAGE}`);

        await ws.prettifyAll().click();
        await expect(toast('Nothing to prettify')).toBeVisible();
      });
    });
  }
}

async function verifySending(page: Page, setup: Setup) {
  const { ctx } = setup;
  const { ws } = editorLocators(page);

  for (const name of ctx.collections) {
    const { format } = ctx.getCollection(name);
    const request = `${format}-ws`;

    await test.step(`${format.toUpperCase()} collection`, async () => {
      await test.step("Verify a message's Send sends only that message", async () => {
        // A message's Send sends only that message over the open connection.
        await openRequestEditor(page, request);
        await ws.connectButton().click();
        await expect(ws.connectionStatusStrip()).toBeVisible();

        await sendMessage(page, 1);
        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(1);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(0);

        await sendMessage(page, 0);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(1);
        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(1);
      });

      await test.step("Verify the URL bar sends the selected message", async () => {
        // The URL bar's Send sends only the selected message.
        await selectMessage(page, 1);
        await ws.runButton().click();

        await expect(ws.incomingMessage().filter({ hasText: SECOND_MESSAGE })).toHaveCount(2);
        await expect(ws.incomingMessage().filter({ hasText: FIRST_MESSAGE })).toHaveCount(1);
      });

      await test.step("Verify editing the URL of a live connection closes it", async () => {
        // A changed URL closes the connection rather than keep sending to the old one.
        await setCodeMirrorValue(page, ws.urlEditor(), `${WS_SERVER_URL}${CHANGED_PATH}`);

        await expect(ws.connectionStatusStrip()).toBeHidden();
        await expect(ws.connectButton()).toBeVisible();
      });
    });
  }
}

async function verifySaving(page: Page, setup: Setup) {
  const { ctx } = setup;

  for (const name of ctx.collections) {
    const { format, location } = ctx.getCollection(name);
    const request = `${format}-ws`;

    await test.step(`${format.toUpperCase()} collection`, async () => {
      await test.step("Verify messages are saved with the request", async () => {
        // Save writes the messages and their names to the request file.
        await openRequestEditor(page, request);
        await saveRequest(page);

        // The save toast can precede the write, so poll the file.
        const readRequestFile = () => fs.readFileSync(path.join(location, name, `${request}.${format}`), 'utf8');
        await expect.poll(readRequestFile).toContain(FIRST_MESSAGE);
        await expect.poll(readRequestFile).toContain(SECOND_MESSAGE);
        await expect.poll(readRequestFile).toContain('message 2');
      });
    });
  }

  // Every request is saved before any editor closes, so closing one doesn't discard another's draft.
  await closeAllEditors(page);
  await verifyReopening(page, setup);
}

async function verifyReopening(page: Page, setup: Setup) {
  const { ctx } = setup;
  const { messages } = editorLocators(page);

  for (const name of ctx.collections) {
    const { format } = ctx.getCollection(name);
    const request = `${format}-ws`;

    await test.step(`${format.toUpperCase()} collection`, async () => {
      await test.step("Verify reopening restores the messages and the selection", async () => {
        // A reopened request shows the saved messages with the saved one selected.
        await openRequestEditor(page, request);

        await expect(messages.items()).toHaveCount(2);
        await expect(messages.label(1)).toHaveText('message 2');
        // The saved selection (the second message) is restored, not the default (the first).
        await expect(messages.item(1)).not.toHaveClass(/disabled/);
        await expect(messages.item(0)).toHaveClass(/disabled/);
        await expect(messages.editor(1)).toContainText(SECOND_MESSAGE);
      });
    });
  }
}

// ---- test ---------------------------------------------------------------------

test('WebSocket messages: add, rename, delete, prettify, send each, send the selected one, save', async ({ workbench, tmpDir }) => {
  const setup = await createSetup(workspace, workbench, tmpDir);

  await test.step('Message editing', () => verifyMessageEditing(workbench, setup));
  await test.step('Sending', () => verifySending(workbench, setup));
  await test.step('Saving', () => verifySaving(workbench, setup));

  // Cleanup the collections, as the window is shared
  await closeAllEditors(workbench);
  for (const name of setup.ctx.collections) {
    await removeCollection(setup.sidebar, name);
  }
});
