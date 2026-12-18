import * as vscode from 'vscode';

const FEEDBACK_DURATION_MS = 3000;

/** A success toast that closes on its own after a few seconds. */
export const showFeedback = (message: string, duration = FEEDBACK_DURATION_MS): void => {
  vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: message },
    () => new Promise((resolve) => setTimeout(resolve, duration))
  );
};
