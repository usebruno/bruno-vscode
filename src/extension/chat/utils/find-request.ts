import * as vscode from 'vscode';
import type { Entity, NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';
import { findCollection } from './find-collection';

/**
 * The request at `requestPath` inside the sidebar collection that `collection` names, as the
 * sidebar shows it. Throws, with what the model can pass instead, when there is none.
 */
export async function findRequest(
  sidebar: Pick<NativeSidebarViewProvider, 'listCollections' | 'findRequestEntity'>,
  collection: string,
  requestPath: string
): Promise<Entity> {
  const { uri, name, format } = await findCollection(sidebar, collection);
  // A path written on Windows may come with its separators.
  const path = requestPath.replace(/\\/g, '/');
  const request = path ? await sidebar.findRequestEntity(vscode.Uri.joinPath(uri, path)) : undefined;

  if (!request) {
    throw new Error(`No request at "${path}" in the collection "${name}". Pass the request file's path inside the collection folder, for example users/get-user.${format}`);
  }

  return request;
}
