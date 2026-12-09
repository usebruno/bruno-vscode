import { useEffect, useMemo, useState } from 'react';
import type {
  EnvironmentVariable,
  GlobalEnvironmentsHostMessage,
  GlobalEnvironmentsScreenMessage,
  GlobalEnvironmentsScreenState
} from '@bruno-types';
import { uuid } from '../../../utils/uuid';
import { onHostMessage, postToHost } from '../ipc';
import EnvironmentList from './EnvironmentList';
import EnvironmentVariables from './EnvironmentVariables';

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
  const [globalEnvs, setGlobalEnvs] = useState<GlobalEnvironmentsScreenState | null>(null);
  // The table ends in a row without a name, for the next variable
  const [blankRow, setBlankRow] = useState(createBlankRow);
  const activeEnvironment = globalEnvs && globalEnvs.environments.find((environment) => environment.uid === globalEnvs.activeEnvironmentUid);

  // The host sends the whole state on every change, and again each time the screen says it is ready
  useEffect(() => {
    const stopListening = onHostMessage<GlobalEnvironmentsHostMessage>(
      (message) => setGlobalEnvs(message.state)
    );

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

  if (!globalEnvs) {
    return null;
  }

  const { environments, activeEnvironmentUid, selectedEnvironmentUid } = globalEnvs;
  const selectedEnvironment = environments.find((environment) => environment.uid === selectedEnvironmentUid);

  if (!selectedEnvironment) {
    return (
      <div className="flex justify-center pt-24 font-medium text-descriptionForeground" data-testid="global-environments-empty-state">
        No Global Environments
      </div>
    );
  }

  const variables = globalEnvs.draft ?? selectedEnvironment.variables;
  const hasBlankRow = variables.length > 0 && !variables[variables.length - 1].name;

  // An edit is shown at once and sent to the host, which keeps it and sends nothing back
  const editVariables = (edited: EnvironmentVariable[]) => {
    // The blank row was given a name, so the table needs another
    if (edited.some(({ uid, name }) => uid === blankRow.uid && name)) {
      setBlankRow(createBlankRow());
    }

    setGlobalEnvs({ ...globalEnvs, draft: edited });
    postToHost<GlobalEnvironmentsScreenMessage>({
      channel: 'global-environments:edit-variables',
      environmentUid: selectedEnvironmentUid,
      variables: edited
    });
  };

  return (
    <div className="flex h-full">
      <EnvironmentList
        environments={environments}
        activeEnvironmentUid={activeEnvironmentUid}
        selectedEnvironmentUid={selectedEnvironmentUid}
      />
      <section className="flex min-w-0 flex-1 flex-col px-5 pb-5 pt-4">
        <h2 className="mb-3 text-lg break-words font-medium" data-testid="environment-title">{selectedEnvironment.name}</h2>
        <EnvironmentVariables
          variables={hasBlankRow ? variables : [...variables, blankRow]}
          activeVariables={activeVariables}
          onChange={editVariables}
        />
      </section>
    </div>
  );
};

export default GlobalEnvironments;
