import * as vscode from 'vscode';
import type { GlobalEnvironment } from '@bruno-types';
import { globalEnvironmentsStore } from '../../store/global-environments';
import UiStateSnapshot from '../../store/ui-state-snapshot';
import { doesItExist } from '../../utils/file';
import type { CollectionRoot } from '../../views/NativeSidebarViewProvider';

/** The names of a collection's environments: the files of its `environments` folder, without their extension. */
export async function listEnvironments({ uri, format }: CollectionRoot): Promise<string[]> {
  const dir = vscode.Uri.joinPath(uri, 'environments');
  if (!(await doesItExist(dir))) {
    return [];
  }

  const extension = `.${format}`;

  return (
    (await vscode.workspace.fs.readDirectory(dir))
      .filter(([name, type]) => (type & vscode.FileType.File) && name.endsWith(extension))
      .map(([name]) => name.slice(0, -extension.length))
  );
}

/** The one of `environments` selected for `collection` in Bruno; undefined when none is, or the selected one is gone. */
export function getSelectedEnvironment(collection: CollectionRoot, environments: string[]): string | undefined {
  const selected = new UiStateSnapshot().findByPathname(collection.uri.fsPath)?.selectedEnvironment;

  return environments.find((name) => name === selected);
}

/** The global environment whose variables reach every request sent from Bruno. */
export function getActiveGlobalEnvironment(): GlobalEnvironment | undefined {
  const activeUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();

  return globalEnvironmentsStore.getGlobalEnvironments().find(({ uid }) => uid === activeUid);
}
