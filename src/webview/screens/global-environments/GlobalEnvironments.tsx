import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  EnvironmentVariable,
  GlobalEnvironmentsHostMessage,
  GlobalEnvironmentsScreenMessage,
  GlobalEnvironmentsScreenState
} from '@bruno-types';
import { IconCopy, IconEdit, IconTrash } from '@tabler/icons';
import { isDraftModified } from '@bruno-utils/environment';
import { uuid } from '@bruno-utils/uuid';
import { takeLostFocus } from '../../utils/focus';
import { onHostMessage, postToHost } from '../ipc';
import EnvironmentList from './EnvironmentList';
import EnvironmentVariables from './EnvironmentVariables';

const ENVIRONMENT_ACTIONS = [
  { action: 'rename', title: 'Rename', Icon: IconEdit },
  { action: 'copy', title: 'Copy', Icon: IconCopy },
  { action: 'delete', title: 'Delete', Icon: IconTrash }
] as const;

function createBlankRow(): EnvironmentVariable {
  return {
    uid: uuid(),
    name: '',
    value: '',
    type: 'text',
    secret: false,
    enabled: true
  };
}

const GlobalEnvironments = () => {
  // What the host last sent, with the edits made since. Null until its first message.
  const [globalEnvsState, setGlobalEnvsState] = useState<GlobalEnvironmentsScreenState | null>(null);
  // The number of edits sent to the host, which says in each state how many it had received
  const editRevision = useRef(0);
  // The table ends in a row without a name, for the next variable
  const [blankRow, setBlankRow] = useState(createBlankRow);
  const activeEnvironment = globalEnvsState && globalEnvsState.environments.find((environment) => environment.uid === globalEnvsState.activeEnvironmentUid);

  // The host sends the whole state on every change, and again each time the screen says it is ready
  useEffect(() => {
    const stopListening = onHostMessage<GlobalEnvironmentsHostMessage>(({ state }) => {
      setGlobalEnvsState((shownState) => {
        // The host built this state before an edit made here reached it: the table on screen is the newer one
        const isEditOnItsWay = shownState
          && state.editRevision < editRevision.current
          && state.selectedEnvironmentUid === shownState.selectedEnvironmentUid;

        return isEditOnItsWay ? { ...state, draft: shownState.draft } : state;
      });
    });

    postToHost<GlobalEnvironmentsScreenMessage>(
      { channel: 'global-environments:ready' }
    );

    return stopListening;
  }, []);

  // A new object would make every value editor highlight its text again
  const activeVariables = useMemo(() => {
    const enabledVariables = activeEnvironment
      ? activeEnvironment.variables.filter(({ enabled }) => enabled)
      : [];

    return {
      values: Object.fromEntries(enabledVariables.map(({ name, value }) => [name, value])),
      secrets: enabledVariables.filter(({ secret }) => secret).map(({ name }) => name),
      scope: 'Global'
    };
  }, [activeEnvironment]);

  if (!globalEnvsState) {
    return null;
  }

  const { environments, activeEnvironmentUid, selectedEnvironmentUid } = globalEnvsState;
  const selectedEnvironment = environments.find((environment) => environment.uid === selectedEnvironmentUid);

  if (!selectedEnvironment) {
    return (
      <div className="flex flex-col items-center gap-3 pt-24" data-testid="global-environments-empty-state">
        <p className="font-medium text-descriptionForeground">No Global Environments</p>
        <div className="flex gap-2">
          <button
            // The screen empties under the Delete button of the last environment
            ref={takeLostFocus}
            type="button"
            className="rounded border border-button-border bg-button-secondaryBackground px-3 py-1 text-button-secondaryForeground hover:bg-button-secondaryHoverBackground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focusBorder"
            onClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
              { channel: 'global-environments:create-environment' }
            )}
            title="Create environment"
            data-testid="create-global-environment"
          >
            Create Environment
          </button>
          <button
            type="button"
            className="rounded border border-button-border bg-button-secondaryBackground px-3 py-1 text-button-secondaryForeground hover:bg-button-secondaryHoverBackground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focusBorder"
            onClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
              { channel: 'global-environments:import-environments' }
            )}
            title="Import environment"
            data-testid="import-global-environment"
          >
            Import Environment
          </button>
        </div>
      </div>
    );
  }

  const variables = globalEnvsState.draft ?? selectedEnvironment.variables;
  const hasBlankRow = variables.length > 0 && !variables[variables.length - 1].name;
  // The host does not answer an edit, so its list is stale for the environment being edited:
  // that one is judged by what is on screen
  const unsavedEnvironmentUids = globalEnvsState.unsavedEnvironmentUids
    .filter((uid) => uid !== selectedEnvironmentUid)
    .concat(
      isDraftModified(variables, selectedEnvironment)
        ? [selectedEnvironmentUid]
        : []
    );

  // An edit is shown at once and sent to the host, which keeps it and sends nothing back
  const editVariables = (edited: EnvironmentVariable[]) => {
    // The blank row was given a name, so the table needs another
    if (edited.some(({ uid, name }) => uid === blankRow.uid && name)) {
      setBlankRow(createBlankRow());
    }

    editRevision.current += 1;
    setGlobalEnvsState({ ...globalEnvsState, draft: edited });
    postToHost<GlobalEnvironmentsScreenMessage>({
      channel: 'global-environments:edit-variables',
      environmentUid: selectedEnvironmentUid,
      variables: edited,
      revision: editRevision.current
    });
  };

  return (
    <div className="flex h-full">
      <EnvironmentList
        environments={environments}
        activeEnvironmentUid={activeEnvironmentUid}
        selectedEnvironmentUid={selectedEnvironmentUid}
        unsavedEnvironmentUids={unsavedEnvironmentUids}
      />
      <section className="flex min-w-0 flex-1 flex-col px-5 pb-5 pt-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="min-w-0 text-lg break-words font-medium" data-testid="environment-title">{selectedEnvironment.name}</h2>
          <div className="flex gap-1">
            {ENVIRONMENT_ACTIONS.map(({ action, title, Icon }) => (
              <button
                key={action}
                type="button"
                className="flex rounded p-1 text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
                title={title}
                aria-label={`${title} ${selectedEnvironment.name}`}
                onClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
                  { channel: `global-environments:${action}-environment`, environmentUid: selectedEnvironmentUid }
                )}
                data-testid={`${action}-global-environment`}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
        <EnvironmentVariables
          environmentUid={selectedEnvironmentUid}
          variables={hasBlankRow ? variables : [...variables, blankRow]}
          activeVariables={activeVariables}
          onChange={editVariables}
        />
      </section>
    </div>
  );
};

export default GlobalEnvironments;
