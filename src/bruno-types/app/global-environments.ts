import type { UID } from '../common';
import type { Environment, EnvironmentVariable } from '../collection';

export interface GlobalEnvironment extends Environment {
  settings?: GlobalEnvironmentSettings;
}

export interface GlobalEnvironmentSettings {
  autoSync?: boolean;
}

export interface GlobalEnvironmentsState {
  globalEnvironments: GlobalEnvironment[];
  activeGlobalEnvironmentUid: UID | null;
}

/** Everything the Global environments screen renders. The host sends it whole on every change. */
export interface GlobalEnvironmentsScreenState {
  environments: GlobalEnvironment[];
  activeEnvironmentUid: UID | null;
  /** The environment whose variables are shown; null when there are no environments. */
  selectedEnvironmentUid: UID | null;
}

/** Host to screen. */
export interface GlobalEnvironmentsHostMessage {
  channel: 'main:global-environments-state';
  state: GlobalEnvironmentsScreenState;
}

/** Screen to host. */
export type GlobalEnvironmentsScreenMessage =
  | { channel: 'global-environments:ready' }
  | { channel: 'global-environments:select-environment'; environmentUid: UID };
