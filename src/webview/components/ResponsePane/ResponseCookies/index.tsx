import { useCallback, useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import Button from 'ui/Button';
import useRequestCookieUrl from 'hooks/useRequestCookieUrl';
import { updateRequestPaneTab } from 'providers/ReduxStore/slices/tabs';
import { ipcRenderer } from 'utils/ipc';
import type { CookieFields, UrlCookies } from '@bruno-types';
import CookieRow, { type CookieChanges } from './CookieRow';
import StyledWrapper from './StyledWrapper';

const cookieId = ({ domain, path, key }: CookieFields): string => JSON.stringify([domain, path, key]);

const ResponseCookies = ({ item, collection }: any) => {
  const dispatch = useDispatch();
  const cookiesVersion = useSelector((state) => state.app.cookiesVersion);
  const { url, isResolved } = useRequestCookieUrl(item, collection);

  const [result, setResult] = useState<UrlCookies | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isResolved) {
      return;
    }
    try {
      setResult(await ipcRenderer.invoke<UrlCookies>('renderer:list-cookies-for-url', url));
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }, [url, isResolved]);

  // Also reloads after each response, which may have set cookies, and after an edit
  useEffect(() => {
    load();
  }, [load, item.response, cookiesVersion]);

  // Adding happens in the request pane
  const openAddForm = () => {
    dispatch(updateRequestPaneTab({ uid: item.uid, requestPaneTab: 'cookies' }));
  };

  // The error is shown here, as the row may already be gone when a blur save fails
  const saveCookie = async (cookie: CookieFields, changes: CookieChanges) => {
    try {
      await ipcRenderer.invoke('renderer:update-cookie', cookie, { ...cookie, ...changes });
    } catch (err) {
      setError(`Could not save "${cookie.key}": ${(err as Error).message}`);
      throw err;
    }
    // Another row may have been opened while this one was saving
    setEditing((current) => (current === cookieId(cookie) ? null : current));
    await load();
  };

  const deleteCookie = async (cookie: CookieFields) => {
    try {
      await ipcRenderer.invoke('renderer:delete-cookie', cookie);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!isResolved) {
    return <StyledWrapper><div className="muted">Enter a URL, with all its variables defined, to see its cookies.</div></StyledWrapper>;
  }

  const query = search.trim().toLowerCase();
  const cookies = result?.cookies.filter(({ key, domain, path }) =>
    [key, domain, path].some((text) => text.toLowerCase().includes(query))) ?? [];

  return (
    <StyledWrapper className="pb-4 w-full">
      <div className="flex items-center gap-2 mb-3">
        <input
          type="text"
          className="search flex-1 min-w-0"
          placeholder="Search cookies"
          aria-label="Search cookies"
          spellCheck={false}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button size="sm" onClick={openAddForm}>Add Cookie</Button>
      </div>

      {error && <div className="error-message mb-2" role="alert">{error}</div>}

      {!result ? (
        !error && <div className="muted">Loading cookies...</div>
      ) : !cookies.length ? (
        <div className="muted">{result.cookies.length ? 'No cookies match your search.' : `No cookies for ${result.host}.`}</div>
      ) : (
        <div className="table-container">
          <table>
            <thead>
              <tr>
                <td className="name-column">Name</td>
                <td>Value</td>
                <td>Details</td>
                <td className="actions-column" />
              </tr>
            </thead>
            <tbody>
              {cookies.map((cookie) => (
                <CookieRow
                  key={cookieId(cookie)}
                  cookie={cookie}
                  isEditing={editing === cookieId(cookie)}
                  onEdit={() => setEditing(cookieId(cookie))}
                  onCancel={() => {
                    setEditing(null);
                    setError('');
                  }}
                  onSave={(changes) => saveCookie(cookie, changes)}
                  onDelete={() => deleteCookie(cookie)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </StyledWrapper>
  );
};

export default ResponseCookies;
