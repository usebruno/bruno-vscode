import type { CollectionRoot, NativeSidebarViewProvider } from '../../views/NativeSidebarViewProvider';

/**
 * The collection in the sidebar that `wanted` names, by its name or its folder path. Throws, with
 * what the model can pass instead, when none or several match.
 */
export async function findCollection(sidebar: Pick<NativeSidebarViewProvider, 'listCollections'>, wantedCollection: string): Promise<CollectionRoot> {
  const collections = await sidebar.listCollections();
  const [match, ...others] = collections.filter(
    ({ name, uri }) => name.toLowerCase() === wantedCollection.toLowerCase() || uri.fsPath === wantedCollection
  );

  if (!match) {
    const names = collections.map(({ name }) => name).join(', ');

    throw new Error(`No collection "${wantedCollection}" in the Bruno sidebar. ${names ? `It has: ${names}` : 'It has no collections'}. bruno_show_collection adds one that is not there, given its folder: the one holding opencollection.yml or bruno.json`);
  }

  if (others.length > 0) {
    const paths = [match, ...others].map(({ uri }) => uri.fsPath).join(', ');

    throw new Error(`Several collections in the Bruno sidebar are named "${wantedCollection}". Pass the folder path of one: ${paths}`);
  }

  return match;
}
