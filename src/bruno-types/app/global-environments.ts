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
  /** The unsaved edit of the selected environment's variables; null when there is none. */
  draft: EnvironmentVariable[] | null;
  /** The environments whose variables have an edit that differs from what is saved. */
  unsavedEnvironmentUids: UID[];
  /** The `revision` of the last edit the host had received when it built this state. */
  editRevision: number;
}

/** Host to screen. */
export interface GlobalEnvironmentsHostMessage {
  channel: 'main:global-environments-state';
  state: GlobalEnvironmentsScreenState;
}

/** Screen to host. */
export type GlobalEnvironmentsScreenMessage =
  | { channel: 'global-environments:ready' }
  | { channel: 'global-environments:create-environment' }
  | { channel: 'global-environments:import-environments' }
  | { channel: 'global-environments:export-environments' }
  | { channel: 'global-environments:save'; environmentUid: UID }
  | { channel: 'global-environments:reset'; environmentUid: UID }
  | { channel: 'global-environments:select-environment'; environmentUid: UID }
  | { channel: 'global-environments:activate-environment'; environmentUid: UID }
  | { channel: 'global-environments:rename-environment'; environmentUid: UID }
  | { channel: 'global-environments:copy-environment'; environmentUid: UID }
  | { channel: 'global-environments:delete-environment'; environmentUid: UID }
  /** The whole table after an edit, numbered from 1 since the screen loaded. The host keeps it and sends no state back. */
  | { channel: 'global-environments:edit-variables'; environmentUid: UID; variables: EnvironmentVariable[]; revision: number };
