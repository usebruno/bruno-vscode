import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as vscode from 'vscode';
import { handleInvoke } from '../ipc/handlers';
import { DIRTY_MARKER } from '../utils/dirty-marker';
import {
  noticeDiskChange,
  registerDirtyStateHandlers,
  registerDocument,
  registerSaveHandler,
  unregisterDocument,
  writeFileViaVSCode
} from './dirty-state-manager';

const request = `meta {
  name: login
  type: http
  seq: 1
}
`;

const registeredPaths: string[] = [];

const fakeDocument = (filePath: string, text: string) => ({
  uri: vscode.Uri.file(filePath),
  getText: () => text,
  positionAt: (offset: number) => new vscode.Position(0, offset),
  lineCount: 1,
  lineAt: () => ({ range: { end: new vscode.Position(0, text.length) } }),
  save: vi.fn().mockResolvedValue(true)
}) as unknown as vscode.TextDocument;

const register = (filePath: string, text: string) => {
  const document = fakeDocument(filePath, text);
  registerDocument(document);
  registeredPaths.push(filePath);
  return document;
};

const willSaveListener = () => {
  const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
  registerSaveHandler(context);
  const [listener] = vi.mocked(vscode.workspace.onWillSaveTextDocument).mock.calls.at(-1)!;
  return listener as (event: vscode.TextDocumentWillSaveEvent) => void;
};

const willSave = (document: vscode.TextDocument) => {
  const waitUntil = vi.fn();
  willSaveListener()({ document, waitUntil } as unknown as vscode.TextDocumentWillSaveEvent);
  return waitUntil;
};

const setDirtyState = (filePath: string, isDirty: boolean) => {
  registerDirtyStateHandlers();
  return handleInvoke('renderer:set-dirty-state', [
    { filePath, itemUid: 'item', collectionUid: 'collection', itemType: 'request', isDirty }
  ]);
};

const markerRange = () =>
  new vscode.Range(new vscode.Position(0, request.length), new vscode.Position(0, request.length + 1));

const lastAppliedEdits = () => {
  const [edit] = vi.mocked(vscode.workspace.applyEdit).mock.calls.at(-1)!;
  return (edit as any).edits;
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  registeredPaths.forEach(unregisterDocument);
  registeredPaths.length = 0;
});

describe('the dirty marker never reaches disk', () => {
  test('a save deletes the marker from the document', async () => {
    const waitUntil = willSave(fakeDocument('/c/login.bru', `${request}${DIRTY_MARKER}`));

    expect(waitUntil).toHaveBeenCalledOnce();
    expect(await waitUntil.mock.calls[0][0]).toEqual([{ range: markerRange(), newText: '' }]);
  });

  test('a save of a marker-free document is left alone', () => {
    expect(willSave(fakeDocument('/c/login.bru', request))).not.toHaveBeenCalled();
  });

  test('a zero width space inside the request is not touched', () => {
    expect(willSave(fakeDocument('/c/login.bru', `docs {\n  a${DIRTY_MARKER}b\n}\n`))).not.toHaveBeenCalled();
  });

  test('files that are not collection files are ignored', () => {
    expect(willSave(fakeDocument('/c/notes.txt', `${request}${DIRTY_MARKER}`))).not.toHaveBeenCalled();
  });

  test('the extension match ignores case', () => {
    expect(willSave(fakeDocument('/c/LOGIN.BRU', `${request}${DIRTY_MARKER}`))).toHaveBeenCalledOnce();
  });
});

describe('marking a document dirty', () => {
  test('adds the marker', async () => {
    const document = register('/c/edited.bru', request);

    await setDirtyState('/c/edited.bru', true);

    expect(lastAppliedEdits()).toEqual([
      { uri: document.uri, range: new vscode.Range(new vscode.Position(0, request.length), new vscode.Position(0, request.length)), newText: DIRTY_MARKER }
    ]);
  });

  test('adds the marker back after a save stripped it', async () => {
    register('/c/edited.bru', request);
    await setDirtyState('/c/edited.bru', true);

    // The save participant removed the marker while the draft is still unsaved.
    const stripped = register('/c/edited.bru', request);
    await setDirtyState('/c/edited.bru', true);

    expect(lastAppliedEdits()).toEqual([
      { uri: stripped.uri, range: new vscode.Range(new vscode.Position(0, request.length), new vscode.Position(0, request.length)), newText: DIRTY_MARKER }
    ]);
  });

  test('does not add a second marker when one is already there', async () => {
    register('/c/edited.bru', `${request}${DIRTY_MARKER}`);

    await setDirtyState('/c/edited.bru', true);

    expect(vscode.workspace.applyEdit).not.toHaveBeenCalled();
  });
});

describe('clearing the dirty state', () => {
  test('removes the marker left behind when a draft is discarded', async () => {
    const document = register('/c/discarded.bru', `${request}${DIRTY_MARKER}`);

    await setDirtyState('/c/discarded.bru', false);

    expect(lastAppliedEdits()).toEqual([{ uri: document.uri, range: markerRange(), newText: '' }]);
    expect(document.save).toHaveBeenCalledOnce();
  });

  test('leaves a document without a marker untouched', async () => {
    const document = register('/c/clean.bru', request);

    await setDirtyState('/c/clean.bru', false);

    expect(vscode.workspace.applyEdit).not.toHaveBeenCalled();
    expect(document.save).not.toHaveBeenCalled();
  });
});

describe('saving a request that changed on disk under unsaved edits', () => {
  const workspace = vscode.workspace as { fs?: unknown };
  const edited = request.replace('login', 'edited in Bruno');
  const onDisk = request.replace('login', 'edited on disk');
  const PROMPT = '"login.bru" changed on disk after you started editing it.';

  /** An open request with unsaved edits, as read from disk before `diskText` was written there. */
  const registerEdited = (diskText: string) => {
    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(
        new TextEncoder().encode(diskText)
      )
    };

    return Object.assign(
      register('/c/login.bru', `${request}${DIRTY_MARKER}`),
      { isDirty: true }
    );
  };

  afterEach(() => {
    delete workspace.fs;
  });

  test('saves without asking when the file is as it was read', async () => {
    const document = registerEdited(request.replace(/\n/g, '\r\n'));

    await writeFileViaVSCode('/c/login.bru', edited);

    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(lastAppliedEdits()).toMatchObject([{ newText: edited }]);
    expect(document.save).toHaveBeenCalledOnce();
  });

  test('saves a document without unsaved edits without reading the disk', async () => {
    workspace.fs = { readFile: vi.fn() };
    const document = register('/c/login.bru', request);

    await writeFileViaVSCode('/c/login.bru', edited);

    expect((workspace.fs as { readFile: unknown }).readFile).not.toHaveBeenCalled();
    expect(document.save).toHaveBeenCalledOnce();
  });

  test('writes nothing when the user keeps the version on disk', async () => {
    const document = registerEdited(onDisk);

    await expect(writeFileViaVSCode('/c/login.bru', edited))
      .rejects
      .toThrow('Not saved: "login.bru" changed on disk');

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      PROMPT,
      { modal: true, detail: 'Saving overwrites that change with your edits.' },
      'Overwrite'
    );
    expect(vscode.workspace.applyEdit).not.toHaveBeenCalled();
    expect(document.save).not.toHaveBeenCalled();
  });

  test('brings the document up to the disk, then saves the edits, when the user overwrites', async () => {
    const document = registerEdited(onDisk);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce('Overwrite' as never);

    await writeFileViaVSCode('/c/login.bru', edited);

    expect(vi.mocked(vscode.commands.executeCommand).mock.calls).toEqual([
      ['vscode.openWith', document.uri, 'bruno.requestEditor', undefined],
      ['workbench.action.files.revert']
    ]);
    expect(lastAppliedEdits()).toMatchObject([{ newText: edited }]);
    expect(document.save).toHaveBeenCalledOnce();
  });

  test('writes nothing when the editor was closed before the answer', async () => {
    const document = registerEdited(onDisk);
    vi.mocked(vscode.window.showWarningMessage).mockImplementationOnce(async () => {
      unregisterDocument('/c/login.bru');

      return 'Overwrite' as never;
    });

    await expect(writeFileViaVSCode('/c/login.bru', edited)).rejects.toThrow('Not saved');

    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    expect(document.save).not.toHaveBeenCalled();
  });

  test('asks once for two saves of the same file, and both get the answer', async () => {
    registerEdited(onDisk);

    const saves = await Promise.allSettled([
      writeFileViaVSCode('/c/login.bru', edited),
      writeFileViaVSCode('/c/login.bru', edited)
    ]);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    expect(saves.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  });
});

describe('a file that changes on disk under unsaved edits in its editor', () => {
  const workspace = vscode.workspace as { fs?: unknown };
  const onDisk = request.replace('login', 'edited on disk');
  const NOTICE = '"login.bru" changed on disk while it has unsaved edits in Bruno. Saving will ask before it overwrites that change.';
  const showNotice = vi.mocked(vscode.window.showWarningMessage) as unknown as ReturnType<typeof vi.fn>;

  /** A request open in a Bruno editor, read from disk before `diskText` was written there. */
  const openInEditor = (diskText: string, isDirty = true) => {
    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(new TextEncoder().encode(diskText))
    };
    const document = Object.assign(
      fakeDocument('/c/login.bru', isDirty ? `${request}${DIRTY_MARKER}` : request),
      { isDirty }
    );
    registerDocument(document, {} as vscode.Webview);
    registeredPaths.push('/c/login.bru');

    return document;
  };

  /** The text of a read-only document the diff shows, as its provider gives it. */
  const shownText = (uri: vscode.Uri) => {
    registerSaveHandler({ subscriptions: [] } as unknown as vscode.ExtensionContext);
    const [, provider] = vi.mocked(vscode.workspace.registerTextDocumentContentProvider).mock.calls.at(-1)!;

    return provider.provideTextDocumentContent(uri, {} as vscode.CancellationToken);
  };

  afterEach(() => {
    delete workspace.fs;
  });

  test('tells the user, and keeps their edits when the notice is dismissed', async () => {
    openInEditor(onDisk);

    await noticeDiskChange('/c/login.bru');

    expect(showNotice).toHaveBeenCalledExactlyOnceWith(NOTICE, 'Show Changes', 'Discard My Edits');
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  test.each([
    ['the editor has no unsaved edits', () => openInEditor(onDisk, false)],
    ['the write was the editor\'s own save', () => openInEditor(request)],
    ['the file is not open in a Bruno editor', () => register('/c/login.bru', `${request}${DIRTY_MARKER}`)]
  ])('says nothing when %s', async (_case, open) => {
    open();

    await noticeDiskChange('/c/login.bru');

    expect(showNotice).not.toHaveBeenCalled();
  });

  test('shows what changed on disk, then asks again', async () => {
    openInEditor(onDisk);
    showNotice.mockResolvedValueOnce('Show Changes');

    await noticeDiskChange('/c/login.bru');

    const [command, opened, disk, title] = vi.mocked(vscode.commands.executeCommand).mock.calls[0]!;

    expect([command, title]).toEqual(['vscode.diff', 'login.bru: as opened ↔ on disk']);
    expect(shownText(opened as vscode.Uri)).toBe(request);
    expect(shownText(disk as vscode.Uri)).toBe(onDisk);
    expect(showNotice).toHaveBeenCalledTimes(2);
  });

  test('drops the edits by reopening the editor on the disk\'s version', async () => {
    const document = openInEditor(onDisk);
    showNotice.mockResolvedValueOnce('Discard My Edits');

    await noticeDiskChange('/c/login.bru');

    expect(vi.mocked(vscode.commands.executeCommand).mock.calls).toEqual([
      ['vscode.openWith', document.uri, 'bruno.requestEditor', undefined],
      ['workbench.action.revertAndCloseActiveEditor'],
      ['vscode.openWith', document.uri, 'bruno.requestEditor', undefined]
    ]);
  });

  test('drops them in the editor group that has the editor, not in the active one', async () => {
    const document = openInEditor(onDisk);
    const tabGroups = vscode.window.tabGroups as unknown as { all: unknown[] };
    tabGroups.all = [
      {
        viewColumn: 1,
        tabs: [{ input: new vscode.TabInputCustom(vscode.Uri.file('/c/other.bru'), 'bruno.requestEditor') }]
      },
      {
        viewColumn: 2,
        tabs: [{ input: new vscode.TabInputCustom(document.uri, 'bruno.requestEditor') }]
      }
    ];
    showNotice.mockResolvedValueOnce('Discard My Edits');

    await noticeDiskChange('/c/login.bru');
    tabGroups.all = [];

    expect(vscode.commands.executeCommand).toHaveBeenNthCalledWith(
      1,
      'vscode.openWith',
      document.uri,
      'bruno.requestEditor',
      2
    );
  });

  test('raises one notice for one change, and another for the next', async () => {
    openInEditor(onDisk);
    await noticeDiskChange('/c/login.bru');
    await noticeDiskChange('/c/login.bru');

    expect(showNotice).toHaveBeenCalledOnce();

    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(
        new TextEncoder().encode(request.replace('login', 'edited again'))
      )
    };
    await noticeDiskChange('/c/login.bru');

    expect(showNotice).toHaveBeenCalledTimes(2);
  });

  test('does not stack a second notice on one that is still up', async () => {
    openInEditor(onDisk);
    let dismiss = () => { };
    showNotice.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      dismiss = () => resolve(undefined);
    }));

    const firstNotice = noticeDiskChange('/c/login.bru');
    await vi.waitFor(() => expect(showNotice).toHaveBeenCalledOnce());
    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(
        new TextEncoder().encode(request.replace('login', 'edited again'))
      )
    };
    await noticeDiskChange('/c/login.bru');
    dismiss();
    await firstNotice;

    expect(showNotice).toHaveBeenCalledOnce();
  });

  test('tells the user of the next change when a notice was left unanswered through a save', async () => {
    openInEditor(onDisk);
    let answer = (_choice: string) => { };
    showNotice.mockImplementationOnce(() => new Promise<string>((resolve) => {
      answer = resolve;
    }));

    const firstNotice = noticeDiskChange('/c/login.bru');
    await vi.waitFor(() => expect(showNotice).toHaveBeenCalledOnce());
    // The save overwrote the disk's version, so the editor and the disk agree again.
    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(new TextEncoder().encode(request))
    };
    await noticeDiskChange('/c/login.bru');
    workspace.fs = {
      readFile: vi.fn().mockResolvedValue(
        new TextEncoder().encode(request.replace('login', 'edited again'))
      )
    };
    await noticeDiskChange('/c/login.bru');

    expect(showNotice).toHaveBeenCalledTimes(2);

    // The first notice is about a change already settled.
    answer('Discard My Edits');
    await firstNotice;

    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  test('does nothing for an editor closed while the notice was up', async () => {
    openInEditor(onDisk);
    showNotice.mockImplementationOnce(async () => {
      unregisterDocument('/c/login.bru');

      return 'Discard My Edits';
    });

    await noticeDiskChange('/c/login.bru');

    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });
});
