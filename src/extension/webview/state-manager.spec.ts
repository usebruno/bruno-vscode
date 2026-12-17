import { describe, test, expect, vi } from 'vitest';
import type * as vscode from 'vscode';
import { WebviewStateManager } from './state-manager';

const createWebview = () => {
  const postMessage = vi.fn();
  const webview = { postMessage } as unknown as vscode.Webview;
  const postedChannels = () => postMessage.mock.calls.map(([message]) => message.channel);

  return { webview, postedChannels };
};

describe('WebviewStateManager', () => {
  test('holds messages for a webview until it is ready, then posts them in order', () => {
    const manager = new WebviewStateManager();
    const { webview, postedChannels } = createWebview();
    manager.addWebview(webview);

    manager.sendTo(webview, 'main:collection-opened');
    manager.broadcast('main:collection-tree-updated');
    manager.sendTo(webview, 'main:set-view');

    expect(postedChannels()).toEqual([]);

    manager.markReady(webview);

    expect(postedChannels()).toEqual([
      'main:collection-opened',
      'main:collection-tree-updated',
      'main:set-view'
    ]);

    manager.sendTo(webview, 'main:trigger-save');

    expect(postedChannels()).toEqual([
      'main:collection-opened',
      'main:collection-tree-updated',
      'main:set-view',
      'main:trigger-save'
    ]);
  });

  test('a broadcast reaches a ready webview at once and waits for one that is not ready', () => {
    const manager = new WebviewStateManager();
    const ready = createWebview();
    const loading = createWebview();

    manager.addWebview(ready.webview);
    manager.markReady(ready.webview);
    manager.addWebview(loading.webview);

    manager.broadcast('main:collection-tree-updated');

    expect(ready.postedChannels()).toEqual(['main:collection-tree-updated']);
    expect(loading.postedChannels()).toEqual([]);

    manager.markReady(loading.webview);

    expect(loading.postedChannels()).toEqual(['main:collection-tree-updated']);
  });

  test('a second markReady posts nothing again', () => {
    const manager = new WebviewStateManager();
    const { webview, postedChannels } = createWebview();

    manager.addWebview(webview);
    manager.sendTo(webview, 'main:set-view');

    manager.markReady(webview);
    manager.markReady(webview);

    expect(postedChannels()).toEqual(['main:set-view']);
  });

  test('a webview is ready from triggering markReady until it is removed', () => {
    const manager = new WebviewStateManager();
    const { webview } = createWebview();

    expect(manager.isReady(webview)).toBe(false);

    manager.addWebview(webview);

    expect(manager.isReady(webview)).toBe(false);

    manager.markReady(webview);

    expect(manager.isReady(webview)).toBe(true);

    manager.removeWebview(webview);

    expect(manager.isReady(webview)).toBe(false);
  });

  test('drops the held messages of a removed webview', () => {
    const manager = new WebviewStateManager();
    const { webview, postedChannels } = createWebview();

    manager.addWebview(webview);
    manager.sendTo(webview, 'main:set-view');
    manager.removeWebview(webview);
    manager.markReady(webview);

    expect(postedChannels()).toEqual([]);
  });

  test('posts at once to a webview it does not track', () => {
    const manager = new WebviewStateManager();
    const { webview, postedChannels } = createWebview();

    manager.sendTo(webview, 'main:set-view');

    expect(postedChannels()).toEqual(['main:set-view']);
  });
});
