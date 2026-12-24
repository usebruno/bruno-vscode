import * as vscode from 'vscode';

interface ToolResult {
  content: unknown[];
}

interface PreparedInvocation {
  invocationMessage: string;
  /** Left out by a tool that runs without asking the user. */
  confirmationMessages?: { title: string; message: vscode.MarkdownString };
}

interface ChatTool<T> {
  invoke(options: { input: T }, token: vscode.CancellationToken): Promise<ToolResult>;
  prepareInvocation(options: { input: T }): Promise<PreparedInvocation | undefined>;
}

/**
 * The part of the editor's chat tool API the extension uses. Declared by hand because the API is
 * newer than the oldest VS Code the extension supports, so `@types/vscode` lacks it.
 */
export interface ChatToolApi {
  lm: {
    registerTool<T>(name: string, tool: ChatTool<T>): vscode.Disposable;
  };
  LanguageModelToolResult: new (content: unknown[]) => ToolResult;
  LanguageModelTextPart: new (value: string) => unknown;
}

/** Undefined in an editor whose chat cannot take tools from an extension. */
export function getChatToolApi(): ChatToolApi | undefined {
  const api = vscode as unknown as Partial<ChatToolApi>;

  return api.lm?.registerTool && api.LanguageModelToolResult && api.LanguageModelTextPart
    ? api as ChatToolApi
    : undefined;
}
