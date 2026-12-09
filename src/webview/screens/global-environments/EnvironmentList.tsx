import { useState } from 'react';
import clsx from 'clsx';
import type { GlobalEnvironment, GlobalEnvironmentsScreenMessage, UID } from '@bruno-types';
import { postToHost } from '../ipc';

interface EnvironmentListProps {
  environments: GlobalEnvironment[];
  activeEnvironmentUid: UID | null;
  selectedEnvironmentUid: UID | null;
}

const EnvironmentList = ({ environments, activeEnvironmentUid, selectedEnvironmentUid }: EnvironmentListProps) => {
  const [searchText, setSearchText] = useState('');

  const filteredEnvironments = environments.filter(({ name }) => {
    return name.toLowerCase().includes(searchText.toLowerCase())
  });

  const handleSelect = (environmentUid: UID) => {
    postToHost<GlobalEnvironmentsScreenMessage>({
      channel: 'global-environments:select-environment',
      environmentUid
    });
  };

  return (
    <nav className="flex w-60 min-w-60 flex-col overflow-hidden border-r p-3" aria-label="Environments">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-descriptionForeground">Environments</h3>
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
              'mb-px flex items-center rounded-md outline-1 -outline-offset-1 outline-contrastActiveBorder',
              uid === selectedEnvironmentUid
                ? 'bg-list-inactiveSelectionBackground text-list-inactiveSelectionForeground outline'
                : 'hover:bg-list-hoverBackground hover:outline-dashed'
            )}
            data-testid={`environment-item-${name}`}
          >
            <button
              type="button"
              className="min-w-0 flex-1 cursor-pointer truncate rounded-md px-2 py-1 text-left focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-focusBorder"
              aria-current={uid === selectedEnvironmentUid}
              onClick={() => handleSelect(uid)}
            >
              {name}
            </button>

            {uid === activeEnvironmentUid && (
              <span className="flex px-1.5 text-testing-iconPassed" role="img" aria-label="Active environment" title="Active environment" data-testid="environment-active-checkmark">
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <path d="M3 8.5l3.5 3.5 6.5-7.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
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
