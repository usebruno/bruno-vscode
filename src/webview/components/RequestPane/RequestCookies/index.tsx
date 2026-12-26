import { useEffect, useState } from 'react';
import { useDispatch } from 'react-redux';
import Button from 'ui/Button';
import Checkbox from 'components/Checkbox';
import useRequestCookieUrl from 'hooks/useRequestCookieUrl';
import { cookiesChanged } from 'providers/ReduxStore/slices/app';
import { ipcRenderer } from 'utils/ipc';
import type { UrlCookies } from '@bruno-types';
import StyledWrapper from './StyledWrapper';

interface CookieFormProps {
  item: any;
  host: string;
}

const CookieForm = ({ item, host }: CookieFormProps) => {
  const dispatch = useDispatch();
  const [fields, setFields] = useState({
    key: '',
    value: '',
    // null follows the request's host until the user types a domain
    domain: null as string | null,
    path: '/',
    expires: '',
    sameSite: '',
    secure: false,
    httpOnly: false,
    includeSubdomains: false
  });
  const [error, setError] = useState('');
  const [savedDomain, setSavedDomain] = useState('');
  const domain = fields.domain ?? host;

  const set = (name: keyof typeof fields, value: string | boolean) => {
    setFields((current) => ({ ...current, [name]: value }));
    setError('');
    setSavedDomain('');
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();

    const { includeSubdomains, sameSite, expires, ...rest } = fields;
    const cookie = {
      ...rest,
      domain,
      hostOnly: !includeSubdomains,
      expires: expires ? new Date(expires).toISOString() : null,
      ...(sameSite && { sameSite })
    };

    try {
      await ipcRenderer.invoke('renderer:add-cookie', cookie);
      dispatch(cookiesChanged());
      setFields((current) => ({ ...current, key: '', value: '' }));
      setSavedDomain(domain);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const textField = (label: string, name: 'key' | 'value' | 'path') => (
    <label className="field">
      <span>{label}</span>
      <input
        type="text"
        value={fields[name]}
        spellCheck={false}
        onChange={(e) => set(name, e.target.value)}
      />
    </label>
  );

  const checkbox = (label: string, name: 'secure' | 'httpOnly' | 'includeSubdomains') => (
    <label className="flex items-center gap-2 cursor-pointer">
      <Checkbox checked={fields[name]} onChange={(e: any) => set(name, e.target.checked)} dataTestId={`cookie-${name}`} />
      <span>{label}</span>
    </label>
  );

  return (
    <StyledWrapper>
      <form onSubmit={save} data-testid="cookie-form">
        <div className="title">Add a cookie</div>
        {textField('Name', 'key')}
        {textField('Value', 'value')}
        <label className="field">
          <span>Domain</span>
          <input
            type="text"
            value={domain}
            spellCheck={false}
            onChange={(e) => set('domain', e.target.value)}
          />
        </label>
        {textField('Path', 'path')}
        <label className="field">
          <span>Expires (empty for a session cookie)</span>
          <input type="datetime-local" value={fields.expires} onChange={(e) => set('expires', e.target.value)} />
        </label>
        <label className="field">
          <span>SameSite</span>
          <select value={fields.sameSite} onChange={(e) => set('sameSite', e.target.value)}>
            <option value="">Not set</option>
            <option value="strict">Strict</option>
            <option value="lax">Lax</option>
            <option value="none">None</option>
          </select>
        </label>
        <div className="flex flex-wrap gap-4">
          {checkbox('Secure', 'secure')}
          {checkbox('HttpOnly', 'httpOnly')}
          {checkbox('Include subdomains', 'includeSubdomains')}
        </div>

        {error && <div className="error-message" role="alert">{error}</div>}
        {savedDomain && (
          <div className="muted" role="status">
            Cookie saved for {savedDomain}.
            {!item.response && ' Send the request to see it in the response Cookies tab.'}
          </div>
        )}

        <div className="flex gap-2">
          <Button size="sm" type="submit">Add Cookie</Button>
        </div>
      </form>
    </StyledWrapper>
  );
};

const RequestCookies = ({ item, collection }: any) => {
  const { url, isResolved } = useRequestCookieUrl(item, collection);
  const [host, setHost] = useState('');

  useEffect(() => {
    setHost('');
    if (!isResolved) {
      return;
    }
    // Without a host the Domain field just starts empty
    ipcRenderer.invoke<UrlCookies>('renderer:list-cookies-for-url', url)
      .then((result) => setHost(result.host))
      .catch(() => {});
  }, [url, isResolved]);

  return <CookieForm key={item.uid} item={item} host={host} />;
};

export default RequestCookies;
