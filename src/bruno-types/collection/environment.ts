import type { UID, BrunoVariableDataType } from '../common';

export interface EnvironmentVariable {
  uid: UID;
  name?: string | null;
  value?: string | number | boolean | Record<string, unknown> | null | undefined;
  type: 'text';
  enabled?: boolean;
  secret?: boolean;
  dataType?: BrunoVariableDataType | undefined;
}

export interface Environment {
  uid: UID;
  name: string;
  variables: EnvironmentVariable[];
}

export type Environments = Environment[];
