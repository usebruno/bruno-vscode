import { useRef, useState } from 'react';
import moment from 'moment';
import { IconCheck, IconPencil, IconTrash, IconX } from '@tabler/icons';
import ActionIcon from 'ui/ActionIcon';
import Checkbox from 'components/Checkbox';
import type { CookieFields } from '@bruno-types';

/** What can be edited in place. Domain and path stay as they are. */
export type CookieChanges = Pick<CookieFields, 'key' | 'value' | 'expires' | 'secure' | 'httpOnly' | 'hostOnly' | 'sameSite'>;

interface CookieRowProps {
  cookie: CookieFields;
  isEditing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (original: CookieFields, changes: CookieChanges) => Promise<void>;
  onDelete: () => void;
}

const toInputDate = (iso: string | null): string => (iso ? moment(iso).format(moment.HTML5_FMT.DATETIME_LOCAL) : '');

const location = ({ domain, path, hostOnly }: CookieFields): string => `${hostOnly ? '' : '.'}${domain}${path}`;

const flags = ({ secure, httpOnly, sameSite }: CookieFields): string =>
  [secure && 'Secure', httpOnly && 'HttpOnly', sameSite && `SameSite=${sameSite}`].filter(Boolean).join(' · ');

const EditingRow = ({ cookie, onCancel, onSave }: Pick<CookieRowProps, 'cookie' | 'onCancel' | 'onSave'>) => {
  // As it was when editing began, even if the list reloads meanwhile
  const [original] = useState(cookie);
  const [isSaving, setIsSaving] = useState(false);
  const [initial] = useState(() => ({
    key: cookie.key,
    value: cookie.value,
    expires: toInputDate(cookie.expires),
    sameSite: cookie.sameSite ?? '',
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    includeSubdomains: !cookie.hostOnly
  }));
  const [fields, setFields] = useState(initial);
  // Stops Enter, blur and Escape from saving twice, or saving after a cancel
  const isClosing = useRef(false);

  const set = (name: keyof typeof fields, value: string | boolean) => {
    setFields((current) => ({ ...current, [name]: value }));
  };

  const cancel = () => {
    if (isSaving) {
      return;
    }
    isClosing.current = true;
    onCancel();
  };

  const save = async () => {
    if (isClosing.current) {
      return;
    }

    // Nothing to write, so the stored cookie is left alone
    if ((Object.keys(initial) as Array<keyof typeof initial>).every((name) => fields[name] === initial[name])) {
      cancel();
      return;
    }

    const { key, value, expires, sameSite, secure, httpOnly, includeSubdomains } = fields;
    isClosing.current = true;
    setIsSaving(true);
    try {
      await onSave(original, {
        key,
        value,
        secure,
        httpOnly,
        hostOnly: !includeSubdomains,
        // The input drops seconds, so an untouched date is sent back as it was
        expires: expires === initial.expires
          ? original.expires
          : expires ? new Date(expires).toISOString() : null,
        // An empty string clears it
        sameSite: (sameSite || undefined) as CookieFields['sameSite']
      } as CookieChanges);
    } catch {
      // The list shows why. The row stays open to fix it.
      isClosing.current = false;
      setIsSaving(false);
    }
  };

  // Saves when focus leaves the row, but not when the whole window loses it
  const handleBlur = (event: React.FocusEvent<HTMLTableRowElement>) => {
    const row = event.currentTarget;

    if (!row.contains(event.relatedTarget as Node | null) && !row.contains(document.activeElement)) {
      save();
    }
  };

  // Enter saves from a field, Escape cancels from anywhere in the row
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      cancel();
    } else if (event.key === 'Enter' && (event.target as HTMLElement).matches('input, select')) {
      event.preventDefault();
      save();
    }
  };

  const checkbox = (label: string, name: 'secure' | 'httpOnly' | 'includeSubdomains') => (
    <label className="flex items-center gap-2 cursor-pointer">
      <Checkbox checked={fields[name]} disabled={isSaving} onChange={(e: any) => set(name, e.target.checked)} dataTestId={`cookie-edit-${name}-${cookie.domain}${cookie.path}-${cookie.key}`} />
      <span>{label}</span>
    </label>
  );

  return (
    <tr className="editing" tabIndex={-1} onKeyDown={handleKeyDown} onBlur={handleBlur}>
      <td>
        <input
          type="text"
          className="cell-input"
          aria-label="Name"
          readOnly={isSaving}
          spellCheck={false}
          value={fields.key}
          onChange={(e) => set('key', e.target.value)}
        />
      </td>
      <td>
        <input
          type="text"
          className="cell-input"
          aria-label="Value"
          readOnly={isSaving}
          spellCheck={false}
          autoFocus
          value={fields.value}
          onChange={(e) => set('value', e.target.value)}
        />
      </td>
      <td>
        <div className="flex flex-col gap-1">
          <div className="muted">{location(cookie)}</div>
          <input
            type="datetime-local"
            readOnly={isSaving}
            className="cell-input"
            aria-label="Expires (empty for no expiry date)"
            title="Expires (empty for no expiry date)"
            value={fields.expires}
            onChange={(e) => set('expires', e.target.value)}
          />
          <select className="cell-input" disabled={isSaving} aria-label="SameSite" title="Saved with the cookie. Bruno does not apply it when sending." value={fields.sameSite} onChange={(e) => set('sameSite', e.target.value)}>
            <option value="">SameSite not set</option>
            <option value="strict">SameSite=strict</option>
            <option value="lax">SameSite=lax</option>
            <option value="none">SameSite=none</option>
          </select>
          {checkbox('Secure', 'secure')}
          {checkbox('HttpOnly', 'httpOnly')}
          {checkbox('Include subdomains', 'includeSubdomains')}
        </div>
      </td>
      <td>
        <div className="flex justify-center gap-1">
          <ActionIcon size="sm" label="Save" disabled={isSaving} onClick={save}>
            <IconCheck size={14} strokeWidth={1.5} />
          </ActionIcon>
          <ActionIcon size="sm" label="Cancel" disabled={isSaving} onClick={cancel}>
            <IconX size={14} strokeWidth={1.5} />
          </ActionIcon>
        </div>
      </td>
    </tr>
  );
};

const CookieRow = ({ cookie, isEditing, onEdit, onCancel, onSave, onDelete }: CookieRowProps) => {
  if (isEditing) {
    return <EditingRow cookie={cookie} onCancel={onCancel} onSave={onSave} />;
  }

  return (
    <tr onDoubleClick={onEdit}>
      <td title={cookie.key}><div className="clamp">{cookie.key}</div></td>
      <td title={cookie.value}><div className="clamp">{cookie.value}</div></td>
      <td className="muted">
        <div>{location(cookie)}</div>
        <div>{cookie.expires ? `Expires ${new Date(cookie.expires).toLocaleString()}` : 'No expiry date'}</div>
        {flags(cookie) && <div>{flags(cookie)}</div>}
      </td>
      <td>
        <div className="flex justify-center gap-1">
          <ActionIcon size="sm" label={`Edit ${cookie.key}`} onClick={onEdit}>
            <IconPencil size={14} strokeWidth={1.5} />
          </ActionIcon>
          <ActionIcon size="sm" className="delete-action" label={`Delete ${cookie.key}`} onClick={onDelete}>
            <IconTrash size={14} strokeWidth={1.5} />
          </ActionIcon>
        </div>
      </td>
    </tr>
  );
};

export default CookieRow;
