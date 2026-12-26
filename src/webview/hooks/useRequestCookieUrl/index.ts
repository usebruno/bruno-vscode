import { getAllVariables } from 'utils/collections';
import { interpolateUrl } from 'utils/url';

/** The request's URL with variables filled in, and whether that was fully possible */
const useRequestCookieUrl = (item: any, collection: any): { url: string; isResolved: boolean } => {
  const rawUrl: string = (item.draft ?? item).request?.url ?? '';
  const url = interpolateUrl({ url: rawUrl, variables: getAllVariables(collection, item) }) ?? '';

  return { url, isResolved: Boolean(url) && !url.includes('{{') };
};

export default useRequestCookieUrl;
