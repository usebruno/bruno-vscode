import * as vscode from 'vscode';

interface IpcResponse {
  type: 'response' | 'event';
  channel?: string;
  requestId?: string;
  result?: unknown;
  error?: string;
  args?: unknown[];
}

export class WebviewStateManager {
  private webviews: Set<vscode.Webview> = new Set();
  /**
   * Messages for a webview that has not sent renderer:ready yet. A message posted before the
   * webview can listen may be dropped, so they wait here until markReady sends them in order.
   */
  private pendingMessages = new Map<vscode.Webview, IpcResponse[]>();
  private _lastActiveEditorWebview: vscode.Webview | null = null;

  addWebview(webview: vscode.Webview): void {
    this.webviews.add(webview);
    this.pendingMessages.set(webview, []);
  }

  isReady(webview: vscode.Webview): boolean {
    return this.webviews.has(webview) && !this.pendingMessages.has(webview);
  }

  markReady(webview: vscode.Webview): void {
    const pendingMessages = this.pendingMessages.get(webview);
    if (!pendingMessages) {
      return;
    }

    this.pendingMessages.delete(webview);

    for (const message of pendingMessages) {
      webview.postMessage(message);
    }
  }

  removeWebview(webview: vscode.Webview): void {
    this.webviews.delete(webview);
    this.pendingMessages.delete(webview);
    if (this._lastActiveEditorWebview === webview) {
      this._lastActiveEditorWebview = null;
    }
  }

  setActiveEditorWebview(webview: vscode.Webview): void {
    this._lastActiveEditorWebview = webview;
  }

  get lastActiveEditorWebview(): vscode.Webview | null {
    return this._lastActiveEditorWebview;
  }

  broadcast(channel: string, ...args: unknown[]): void {
    const message: IpcResponse = {
      type: 'event',
      channel,
      args
    };
    for (const webview of this.webviews) {
      this.post(webview, message);
    }
  }

  sendTo(webview: vscode.Webview, channel: string, ...args: unknown[]): void {
    const message: IpcResponse = {
      type: 'event',
      channel,
      args
    };
    this.post(webview, message);
  }

  dispose(): void {
    this.webviews.clear();
    this.pendingMessages.clear();
  }

  private post(webview: vscode.Webview, message: IpcResponse): void {
    const pendingMessages = this.pendingMessages.get(webview);
    if (pendingMessages) {
      pendingMessages.push(message);

      return;
    }

    webview.postMessage(message);
  }
}

export const stateManager = new WebviewStateManager();
