import type { GlobalEnvironmentsScreenState } from '@bruno-types';

import EnvironmentList from './EnvironmentList';
import EnvironmentVariables from './EnvironmentVariables';

const GlobalEnvironments = ({ state }: { state: GlobalEnvironmentsScreenState }) => {
  const { environments, activeEnvironmentUid, selectedEnvironmentUid } = state;
  const selectedEnvironment = environments.find((environment) => environment.uid === selectedEnvironmentUid);

  if (!selectedEnvironment) {
    return (
      <div className="flex justify-center pt-24 font-medium text-descriptionForeground" data-testid="global-environments-empty-state">
        No Global Environments
      </div>
    );
  }

  return (
    <div className="flex h-full">
      <EnvironmentList
        environments={environments}
        activeEnvironmentUid={activeEnvironmentUid}
        selectedEnvironmentUid={selectedEnvironmentUid}
      />
      <section className="flex min-w-0 flex-1 flex-col px-5 pb-5 pt-4">
        <h2 className="mb-3 text-lg break-words font-medium" data-testid="environment-title">{selectedEnvironment.name}</h2>
        <EnvironmentVariables variables={selectedEnvironment.variables} />
      </section>
    </div>
  );
};

export default GlobalEnvironments;
