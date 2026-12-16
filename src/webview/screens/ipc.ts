/**
 * A screen's line to the extension host. A screen keeps nothing the host could not send again:
 * it renders the state the host posts and posts the user's actions back.
 */

// VS Code hands this out once per webview load
const vscode = acquireVsCodeApi();

export const postToHost = <Message>(message: Message): void => {
  vscode.postMessage(message);
};

export const onHostMessage = <Message>(listener: (message: Message) => void): (() => void) => {
  const onMessage = (event: MessageEvent<Message>) => listener(event.data);

  window.addEventListener('message', onMessage);

  return () => window.removeEventListener('message', onMessage);
};
