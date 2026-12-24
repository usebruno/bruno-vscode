import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as vscode from 'vscode';

import { openGetStartedWalkthrough, showWalkthroughOnce } from './walkthrough';

const createMockContext = (stored: Record<string, unknown> = {}) => {
  const store = new Map<string, unknown>(Object.entries(stored));

  return {
    extension: { id: 'bruno-api-client.bruno' },
    globalState: {
      get: (key: string) => store.get(key),
      update(key: string, value: unknown) {
        store.set(key, value);

        return Promise.resolve();
      }
    }
  } as unknown as vscode.ExtensionContext;
};

const setOpenOnInstall = (enabled: boolean) => {
  vi.mocked(vscode.workspace.getConfiguration)
    .mockImplementation((section?: string) => ({
      get: (key: string, fallback?: unknown) =>
        section === 'workbench.welcomePage.walkthroughs' && key === 'openOnInstall' ? enabled : fallback
    }) as unknown as vscode.WorkspaceConfiguration);
};

const getCalls = (command: string) =>
  vi.mocked(vscode.commands.executeCommand).mock.calls
    .filter(([name]) => name === command)
    .map(([, ...args]) => args);

describe('showWalkthroughOnce', () => {
  beforeEach(() => {
    vi.mocked(vscode.commands.executeCommand).mockClear();
    setOpenOnInstall(true);
  });

  test('opens Get Started once for a new install and keeps it as that user\'s walkthrough', async () => {
    const context = createMockContext();

    await showWalkthroughOnce(context, true);
    await showWalkthroughOnce(context, false);

    expect(getCalls('workbench.action.openWalkthrough')).toEqual([
      ['bruno-api-client.bruno#getStartedWalkthrough', false]
    ]);
    expect(getCalls('setContext')).toEqual([
      ['bruno.walkthrough', 'getStartedWalkthrough'],
      ['bruno.walkthrough', 'getStartedWalkthrough']
    ]);
  });

  test('opens the release walkthrough once for a user who updates', async () => {
    const context = createMockContext();

    await showWalkthroughOnce(context, false);
    await showWalkthroughOnce(context, false);

    expect(getCalls('workbench.action.openWalkthrough')).toEqual([
      ['bruno-api-client.bruno#releaseWalkthrough', false]
    ]);
    expect(getCalls('setContext')).toEqual([
      ['bruno.walkthrough', 'releaseWalkthrough'],
      ['bruno.walkthrough', 'releaseWalkthrough']
    ]);
  });

  test('opens the release walkthrough for a user who installed during an earlier release', async () => {
    const context = createMockContext({
      'bruno.walkthrough.installedRelease': '6.1.0',
      'bruno.walkthrough.shownRelease': '6.1.0'
    });

    await showWalkthroughOnce(context, false);

    expect(getCalls('workbench.action.openWalkthrough')).toEqual([
      ['bruno-api-client.bruno#releaseWalkthrough', false]
    ]);
  });

  test('opens nothing when the user turned walkthroughs on install off, now or later', async () => {
    const context = createMockContext();
    setOpenOnInstall(false);

    await showWalkthroughOnce(context, true);
    setOpenOnInstall(true);
    await showWalkthroughOnce(context, false);

    expect(getCalls('workbench.action.openWalkthrough')).toEqual([]);
    expect(getCalls('setContext')).toHaveLength(2);
  });

  test('tries again on the next activation when the walkthrough failed to open', async () => {
    const context = createMockContext();
    vi.mocked(vscode.commands.executeCommand)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('open failed'));

    await expect(showWalkthroughOnce(context, false)).rejects.toThrow('open failed');
    await showWalkthroughOnce(context, false);
    await showWalkthroughOnce(context, false);

    expect(getCalls('workbench.action.openWalkthrough')).toEqual([
      ['bruno-api-client.bruno#releaseWalkthrough', false],
      ['bruno-api-client.bruno#releaseWalkthrough', false]
    ]);
  });
});

describe('openGetStartedWalkthrough', () => {
  test('makes Get Started visible to any user before opening it', async () => {
    vi.mocked(vscode.commands.executeCommand).mockClear();

    await openGetStartedWalkthrough(createMockContext());

    expect(vi.mocked(vscode.commands.executeCommand).mock.calls).toEqual([
      ['setContext', 'bruno.walkthrough.getStartedRequested', true],
      ['workbench.action.openWalkthrough', 'bruno-api-client.bruno#getStartedWalkthrough', false]
    ]);
  });
});
