import { useRef, useState } from 'react';
import clsx from 'clsx';
import { IconCheck, IconDownload, IconPlus, IconUpload } from '@tabler/icons';
import type { GlobalEnvironment, GlobalEnvironmentsScreenMessage, UID } from '@bruno-types';
import { takeLostFocus } from '../../utils/focus';
import { postToHost } from '../ipc';

const LIST_ACTIONS = [
  { action: 'create-environment', title: 'Create environment', Icon: IconPlus, testId: 'create-global-environment' },
  { action: 'import-environments', title: 'Import environment', Icon: IconDownload, testId: 'import-global-environments' },
  { action: 'export-environments', title: 'Export environment', Icon: IconUpload, testId: 'export-global-environments' }
] as const;

interface EnvironmentListProps {
  environments: GlobalEnvironment[];
  activeEnvironmentUid: UID | null;
  selectedEnvironmentUid: UID | null;
  unsavedEnvironmentUids: UID[];
}

const EnvironmentList = ({ environments, activeEnvironmentUid, selectedEnvironmentUid, unsavedEnvironmentUids }: EnvironmentListProps) => {
  const [searchText, setSearchText] = useState('');
  // The name button of each rendered row
  const environmentNameButtons = useRef(new Map<UID, HTMLButtonElement>());

  const filteredEnvironments = environments.filter(({ name }) => {
    return name.toLowerCase().includes(searchText.toLowerCase());
  });

  const handleSelect = (environmentUid: UID) => {
    postToHost<GlobalEnvironmentsScreenMessage>({
      channel: 'global-environments:select-environment',
      environmentUid
    });
  };

  const handleActivate = (environmentUid: UID) => {
    // The pressed button gives way to the checkmark, so focus moves to the row's name
    environmentNameButtons.current.get(environmentUid).focus();
    postToHost<GlobalEnvironmentsScreenMessage>({
      channel: 'global-environments:activate-environment',
      environmentUid
    });
  };

  return (
    <nav className="flex w-60 min-w-60 flex-col overflow-hidden border-r p-3" aria-label="Environments">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-descriptionForeground">Environments</h3>
        <div className="flex gap-1">
          {LIST_ACTIONS.map(({ action, title, Icon, testId }, index) => (
            <button
              key={action}
              // The first one takes the focus an emptied screen leaves behind
              ref={index === 0 ? takeLostFocus : undefined}
              type="button"
              className="flex rounded p-0.5 text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
              title={title}
              aria-label={title}
              onClick={() => postToHost<GlobalEnvironmentsScreenMessage>({ channel: `global-environments:${action}` })}
              data-testid={testId}
            >
              <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <input
        type="search"
        className="w-full rounded border border-input-border bg-input-background px-2 py-1 text-input-foreground outline-none focus:border-focusBorder"
        placeholder="Search environments..."
        aria-label="Search environments"
        value={searchText}
        onChange={(event) => setSearchText(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        data-testid="environments-search"
      />

      <ul className="mt-2 overflow-y-auto" data-testid="environments-list">
        {filteredEnvironments.map(({ uid, name }) => (
          // High contrast themes set no hover or selection background: there a row is marked by an
          // outline, in a colour that is transparent in every other theme
          <li
            key={uid}
            className={clsx(
              'group mb-px flex items-center rounded-md outline-1 -outline-offset-1 outline-contrastActiveBorder',
              uid === selectedEnvironmentUid
                ? 'bg-list-inactiveSelectionBackground text-list-inactiveSelectionForeground outline'
                : 'hover:bg-list-hoverBackground hover:outline-dashed'
            )}
            data-testid={`environment-item-${name}`}
            data-vscode-context={JSON.stringify({
              webviewSection: 'environment',
              environmentUid: uid,
              preventDefaultContextMenuItems: true
            })}
          >
            <button
              ref={(button) => {
                if (button) {
                  environmentNameButtons.current.set(uid, button);
                } else {
                  environmentNameButtons.current.delete(uid);
                }
              }}
              type="button"
              className="min-w-0 flex-1 cursor-pointer truncate rounded-md px-2 py-1 text-left focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-focusBorder"
              title={name}
              aria-current={uid === selectedEnvironmentUid}
              onClick={() => handleSelect(uid)}
              onDoubleClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
                { channel: 'global-environments:rename-environment', environmentUid: uid }
              )}
            >
              {name}
            </button>

            {unsavedEnvironmentUids.includes(uid) && (
              <span
                className="px-1 text-xs"
                role="img"
                aria-label="Unsaved changes"
                title="Unsaved changes"
                data-testid={`environment-unsaved-${name}`}>
                ●
              </span>
            )}

            {uid === activeEnvironmentUid
              ? (
                <span
                  className="flex px-1.5 text-testing-iconPassed"
                  role="img"
                  aria-label="Active environment"
                  title="Active environment"
                  data-testid="environment-active-checkmark">
                  <IconCheck size={16} strokeWidth={2} aria-hidden="true" />
                </span>
              )
              : (
                // Shown when the pointer is on the row or the keyboard is on the button
                <button
                  type="button"
                  className="mx-1 flex rounded p-0.5 text-icon-foreground opacity-0 outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder group-hover:opacity-100"
                  title="Activate environment"
                  aria-label={`Activate ${name}`}
                  onClick={() => handleActivate(uid)}
                  data-testid={`environment-activate-${name}`}
                >
                  <IconCheck size={16} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
          </li>
        ))}
      </ul>

      <div role="status">
        {filteredEnvironments.length <= 0 && (
          <div className="p-2 text-sm italic text-descriptionForeground">
            No environments
          </div>
        )}
      </div>
    </nav>
  );
};

export default EnvironmentList;
