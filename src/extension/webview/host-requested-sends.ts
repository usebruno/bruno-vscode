import * as vscode from 'vscode';
import type { GlobalEnvironmentsState } from '@bruno-types';
import type { TriggerSend } from '../../utils/collection';
import { globalEnvironmentsStore } from '../store/global-environments';
import { stateManager } from './state-manager';

/** How long a webview has to start a send it was asked for, before the wait on its response is given up. */
const SEND_START_TIMEOUT_MS = 15_000;

/** A request the extension has a webview send, for a caller waiting on the response. */
interface RequestedSend {
  /** The environment of the collection to send with, whichever the webview has selected; undefined for none. */
  environment: string | undefined;
  /** Set once the webview was asked to send, which happens once: it then has this long to start. */
  startTimer?: ReturnType<typeof setTimeout>;
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

// By item uid. An entry is removed when its send settles, and by every way its webview can go first.
const requestedSends = new Map<string, RequestedSend>();

/** Ends the wait on `itemUid`'s response, if there is one, the way `settle` says. */
function settleRequestedSend(itemUid: string, settle: (requested: RequestedSend) => void): void {
  const requested = requestedSends.get(itemUid);

  if (requested) {
    requestedSends.delete(itemUid);
    clearTimeout(requested.startTimer);
    settle(requested);
  }
}

/** The request the host asked for, when a webview's invoke sends one; undefined for any other invoke. Its first argument is the item. */
function requestedItemUid(channel: string, args: unknown[]): string | undefined {
  const item = args[0];
  const uid = channel === 'send-http-request' && typeof item === 'object' && item !== null ? (item as { uid?: unknown }).uid : undefined;

  return typeof uid === 'string' && requestedSends.has(uid) ? uid : undefined;
}

/**
 * Waits for the response of the HTTP or GraphQL request `itemUid`, which `open` gets in front of
 * the user in a webview that is then asked to send it (`triggerRequestedSend`). Rejects when that
 * webview closes, does not start the send, or `token` is cancelled, before a response arrives.
 */
export async function requestSend(
  itemUid: string,
  environment: string | undefined,
  token: vscode.CancellationToken,
  open: () => Promise<void>
): Promise<Record<string, unknown>> {
  const response = new Promise<Record<string, unknown>>((resolve, reject) => {
    requestedSends.set(itemUid, { environment, resolve, reject });
  });
  const cancellation = token.onCancellationRequested(() => {
    settleRequestedSend(itemUid, (requested) => requested.reject(new vscode.CancellationError()));
  });

  try {
    const [received] = await Promise.all([response, open()]);

    return received;
  } finally {
    settleRequestedSend(itemUid, (requested) => requested.reject(new Error('The request was not sent')));
    cancellation.dispose();
  }
}

/** Has `webview` send the request of `target` when a caller awaits its response and it was not asked yet. */
export function triggerRequestedSend(webview: vscode.Webview, target: Omit<TriggerSend, 'environment'>): void {
  const requested = requestedSends.get(target.itemUid);
  if (!requested || requested.startTimer) {
    return;
  }

  requested.startTimer = setTimeout(() => {
    settleRequestedSend(target.itemUid, ({ reject }) => reject(new Error('Bruno did not send the request: its editor did not load it in time')));
  }, SEND_START_TIMEOUT_MS);

  // A webview opened for this send can be asked before its own start has brought it the global
  // environments, and would send without their variables: it is sent them first.
  stateManager.sendTo(
    webview,
    'main:load-global-environments',
    {
      globalEnvironments: globalEnvironmentsStore.getGlobalEnvironments(),
      activeGlobalEnvironmentUid: globalEnvironmentsStore.getActiveGlobalEnvironmentUid()
    } satisfies GlobalEnvironmentsState
  );
  stateManager.sendTo(
    webview,
    'main:trigger-send',
    { ...target, environment: requested.environment ?? null } satisfies TriggerSend
  );
}

/** Runs a webview's invoke. When it is the send the host requested, its outcome is also the caller's. */
export async function runInvoke(channel: string, args: unknown[], run: () => Promise<unknown>): Promise<unknown> {
  const itemUid = requestedItemUid(channel, args);
  if (itemUid === undefined) {
    return run();
  }

  // The send has started: from here its own outcome ends the wait.
  clearTimeout(requestedSends.get(itemUid)?.startTimer);

  try {
    const result = await run();
    settleRequestedSend(itemUid, ({ resolve }) => resolve(result as Record<string, unknown>));

    return result;
  } catch (error) {
    settleRequestedSend(
      itemUid,
      ({ reject }) => reject(error instanceof Error
        ? error
        : new Error('Unknown error')
      )
    );

    throw error;
  }
}

/** Ends the wait on a request whose webview is gone. */
export function abandonRequestedSend(itemUid: string): void {
  settleRequestedSend(itemUid, ({ reject }) => reject(new Error('The request was closed before its response arrived')));
}
