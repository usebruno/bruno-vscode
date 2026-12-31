import { useCallback, useEffect, useRef, useState } from 'react';
import Button from 'ui/Button';
import useRequestCookieUrl from 'hooks/useRequestCookieUrl';
import { ipcRenderer } from 'utils/ipc';
import type { CookieFields, UrlCookies } from '@bruno-types';
import CookieRow, { type CookieChanges } from './CookieRow';
import StyledWrapper from './StyledWrapper';

const cookieId = ({ domain, path, key }: CookieFields): string => JSON.stringify([domain, path, key]);

const ResponseCookies = ({ item, collection, onAddCookie }: any) => {
  const { url, isResolved } = useRequestCookieUrl(item, collection);

  const [loaded, setLoaded] = useState<(UrlCookies & { url: string }) | null>(null);
  const latestLoad = useRef(0);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  // Several rows can be open, so opening one never discards another's unsaved input
  const [editing, setEditing] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (!isResolved) {
      return;
    }
    // Only the newest lookup may update the list, as an older one can answer last
    const request = ++latestLoad.current;
    try {
      const next = await ipcRenderer.invoke<UrlCookies>('renderer:list-cookies-for-url', url);
      if (request === latestLoad.current) {
        setLoaded({ ...next, url });
        // Forgets open rows of cookies that are gone, such as after a rename
        const listed = new Set(next.cookies.map(cookieId));
        setEditing((current) => current.filter((id) => listed.has(id)));
        setError('');
      }
    } catch (err) {
      if (request === latestLoad.current) {
        setError((err as Error).message);
      }
    }
  }, [url, isResolved]);

  // Never shows the cookies of a previous URL while the new ones load
  const result = loaded?.url === url ? loaded : null;

  // Also reloads after each response, which may have set cookies
  useEffect(() => {
    load();
  }, [load, item.response]);

  // Always the latest, so a slow save never reloads a URL the request has left
  const loadRef = useRef(load);
  loadRef.current = load;

  // Sent by the extension after any add, edit or delete
  useEffect(() => ipcRenderer.on('main:cookies-changed', () => loadRef.current()), []);

  const closeRow = (id: string) => setEditing((current) => current.filter((open) => open !== id));

  // The error is shown here, as the row may already be gone when a blur save fails
  const saveCookie = async (cookie: CookieFields, changes: CookieChanges) => {
    try {
      await ipcRenderer.invoke('renderer:update-cookie', cookie, { ...cookie, ...changes });
    } catch (err) {
      // Shows what the jar holds now, then why the save failed
      await loadRef.current();
      setError(`Could not save "${cookie.key}": ${(err as Error).message}`);
      throw err;
    }
    closeRow(cookieId(cookie));
  };

  const deleteCookie = async (cookie: CookieFields) => {
    try {
      await ipcRenderer.invoke('renderer:delete-cookie', cookie);
    } catch (err) {
      await loadRef.current();
      setError((err as Error).message);
    }
  };

  if (!isResolved) {
    return <StyledWrapper><div className="muted">Enter a URL, with all its variables defined, to see its cookies.</div></StyledWrapper>;
  }

  const query = search.trim().toLowerCase();
  // A row being edited stays, whatever the search says
  const cookies = result?.cookies.filter((cookie) => editing.includes(cookieId(cookie))
    || [cookie.key, cookie.domain, cookie.path].some((text) => text.toLowerCase().includes(query))) ?? [];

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
        <Button size="sm" onClick={onAddCookie}>Add Cookie</Button>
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
                  isEditing={editing.includes(cookieId(cookie))}
                  onEdit={() => setEditing((current) => [...current, cookieId(cookie)])}
                  onCancel={() => {
                    closeRow(cookieId(cookie));
                    setError('');
                  }}
                  onSave={saveCookie}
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
