import { expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import { openPreferencesPanel } from './preferences-panel';

const { createPanel, refresh, sendTo } = vi.hoisted(() => ({
  createPanel: vi.fn(), refresh: vi.fn(), sendTo: vi.fn()
}));

vi.mock('vscode', () => ({
  window: { createWebviewPanel: createPanel }, ViewColumn: { One: 1 }, Uri: { joinPath: vi.fn() }
}));
vi.mock('../webview/helper', () => ({ WebviewHelper: { getHtmlForWebview: () => '' } }));
vi.mock('../webview/state-manager', () => ({ stateManager: { addWebview: vi.fn(), removeWebview: vi.fn(), sendTo } }));
vi.mock('../ipc/network/proxy-utils', () => ({ refreshSystemProxySnapshot: refresh, isValidSystemEndpoint: () => true }));
vi.mock('../ipc/handlers', () => ({}));

it('refreshes retained preferences without duplicating initial discovery or exposing credentials', async () => {
  const panel = { webview: { onDidReceiveMessage: vi.fn() }, reveal: vi.fn(), onDidDispose: vi.fn() };
  const context = { extensionUri: {} } as ExtensionContext;
  createPanel.mockReturnValue(panel);
  try {
    await openPreferencesPanel(context);
    expect(refresh).not.toHaveBeenCalled();
    refresh.mockReturnValueOnce({ http_proxy: 'http://user:secret@proxy.test:3128' });
    await openPreferencesPanel(context);
    expect(sendTo).toHaveBeenLastCalledWith(panel.webview, 'main:load-system-proxy-env', expect.objectContaining({
      http_proxy: 'http://proxy.test:3128', pacConfigured: undefined
    }));
    sendTo.mockClear();
    await openPreferencesPanel(context);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(panel.reveal).toHaveBeenCalledTimes(2);
    expect(sendTo).not.toHaveBeenCalled();
    expect(createPanel).toHaveBeenCalledOnce();
  } finally {
    panel.onDidDispose.mock.calls[0]?.[0]();
  }
});
