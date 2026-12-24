/**
 * Mock for the 'vscode' module used in unit tests.
 * Stubs out VS Code APIs that extension code imports.
 */
import { posix } from 'node:path';
import { vi } from 'vitest';

export const Uri = {
  parse: (value: string) => ({
    scheme: 'https',
    authority: '',
    path: value,
    query: '',
    fragment: '',
    fsPath: value,
    with: () => Uri.parse(value),
    toString: () => value
  }),
  file: (path: string) => ({
    scheme: 'file',
    authority: '',
    path,
    query: '',
    fragment: '',
    fsPath: path,
    with: (change: { path?: string } = {}) => Uri.file(change.path ?? path),
    toString: () => `file://${path}`
  }),
  joinPath: (uri: { path: string }, ...segments: string[]) => Uri.file(posix.join(uri.path, ...segments)),
  from: ({ scheme, path }: { scheme: string; path: string }) => ({ ...Uri.file(path), scheme, toString: () => `${scheme}:${path}` })
};

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64
}

export enum UIKind {
  Desktop = 1,
  Web = 2
}

export const env = {
  openExternal: vi.fn().mockResolvedValue(true),
  uriScheme: 'vscode',
  uiKind: UIKind.Desktop,
  remoteName: undefined as string | undefined
};

export const window = {
  tabGroups: { all: [] as unknown[] },
  registerUriHandler: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  onDidChangeWindowState: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  showInformationMessage: vi.fn().mockResolvedValue(undefined),
  showErrorMessage: vi.fn().mockResolvedValue(undefined),
  showWarningMessage: vi.fn().mockResolvedValue(undefined),
  createOutputChannel: vi.fn().mockReturnValue({
    appendLine: vi.fn(),
    append: vi.fn(),
    clear: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn()
  })
};

export class EventEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();

  event = (listener: (value: T) => void) => {
    this.listeners.add(listener);

    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(value: T): void {
    // As VS Code does: a listener that throws does not keep the event from the others
    this.listeners.forEach((listener) => {
      try {
        listener(value);
      } catch (error) {
        console.error(error);
      }
    });
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export class CancellationError extends Error {}

export class TabInputCustom {
  constructor(readonly uri: { toString(): string }, readonly viewType: string) {}
}

export class MarkdownString {
  value = '';

  appendCodeblock(code: string, language = ''): this {
    this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;

    return this;
  }

  appendText(text: string): this {
    this.value += text;

    return this;
  }
}

export class Position {
  constructor(public readonly line: number, public readonly character: number) {}
}

export class Range {
  constructor(public readonly start: Position, public readonly end: Position) {}
}

export const TextEdit = {
  delete: (range: Range) => ({ range, newText: '' }),
  replace: (range: Range, newText: string) => ({ range, newText })
};

export class WorkspaceEdit {
  public readonly edits: { uri: unknown; range: Range; newText: string }[] = [];

  delete(uri: unknown, range: Range): void {
    this.edits.push({ uri, range, newText: '' });
  }

  insert(uri: unknown, position: Position, newText: string): void {
    this.edits.push({ uri, range: new Range(position, position), newText });
  }

  replace(uri: unknown, range: Range, newText: string): void {
    this.edits.push({ uri, range, newText });
  }
}

export class FileSystemError extends Error {
  code = 'Unknown';

  static FileNotFound(message: string): FileSystemError {
    return Object.assign(new FileSystemError(message), { code: 'FileNotFound' });
  }

  static NoPermissions(message: string): FileSystemError {
    return Object.assign(new FileSystemError(message), { code: 'NoPermissions' });
  }
}

export const workspace = {
  getConfiguration: vi.fn().mockReturnValue({
    get: vi.fn(),
    update: vi.fn().mockResolvedValue(undefined),
    has: vi.fn().mockReturnValue(false),
    inspect: vi.fn()
  }),
  workspaceFolders: [] as any[],
  getWorkspaceFolder: vi.fn(),
  fs: {
    delete: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({})
  },
  applyEdit: vi.fn().mockResolvedValue(true),
  openTextDocument: vi.fn(),
  registerTextDocumentContentProvider: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  onDidChangeTextDocument: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  onDidCloseTextDocument: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  onDidSaveTextDocument: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  onWillSaveTextDocument: vi.fn().mockReturnValue({ dispose: vi.fn() })
};

export const commands = {
  registerCommand: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  executeCommand: vi.fn().mockResolvedValue(undefined)
};

export const ExtensionContext = {};

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3
}

export default {
  Uri,
  FileType,
  UIKind,
  env,
  window,
  workspace,
  commands,
  ConfigurationTarget,
  CancellationError,
  TabInputCustom,
  EventEmitter,
  MarkdownString,
  Position,
  Range,
  TextEdit,
  WorkspaceEdit
};
