import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import { uuid } from 'utils/common/index';
import { environmentSchema } from '@usebruno/schema';
import { getDataTypeFromValue } from '@usebruno/common/utils';
import { applyScriptVars, getScriptModifiedKeys } from 'utils/environments';
import { cloneDeep } from 'lodash';

type AppThunk = (dispatch: (action: unknown) => void, getState: () => any) => unknown;

interface GlobalEnvironment {
  uid: string;
  name: string;
  variables: any[];
}

interface GlobalEnvironmentDraft {
  environmentUid: string;
  variables: any[];
}

export interface SliceState {
  globalEnvironments: GlobalEnvironment[];
  activeGlobalEnvironmentUid: string | null;
  globalEnvironmentDraft: GlobalEnvironmentDraft | null;
}

const initialState: SliceState = {
  globalEnvironments: [],
  activeGlobalEnvironmentUid: null,
  globalEnvironmentDraft: null
};

export const globalEnvironmentsSlice = createSlice({
  name: 'global-environments',
  initialState,
  reducers: {
    updateGlobalEnvironments: (state, action: PayloadAction<any>) => {
      state.globalEnvironments = action.payload?.globalEnvironments;
      state.activeGlobalEnvironmentUid = action.payload?.activeGlobalEnvironmentUid;
    },
    _addGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { name, uid, variables = [] } = action.payload;
      if (name?.length) {
        state.globalEnvironments.push({
          uid,
          name,
          variables
        });
      }
    },
    _saveGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { environmentUid: globalEnvironmentUid, variables } = action.payload;
      if (globalEnvironmentUid) {
        const environment = state.globalEnvironments.find((env) => env?.uid == globalEnvironmentUid);
        if (environment) {
          environment.variables = variables;
        }
      }
    },
    _renameGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { environmentUid: globalEnvironmentUid, name } = action.payload;
      if (globalEnvironmentUid) {
        const environment = state.globalEnvironments.find((env) => env?.uid == globalEnvironmentUid);
        if (environment) {
          environment.name = name;
        }
      }
    },
    _copyGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { name, uid, variables } = action.payload;
      if (name?.length && uid) {
        state.globalEnvironments.push({
          uid,
          name,
          variables
        });
      }
    },
    _selectGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { environmentUid: globalEnvironmentUid } = action.payload;
      if (globalEnvironmentUid) {
        const environment = state.globalEnvironments.find((env) => env?.uid == globalEnvironmentUid);
        if (environment) {
          state.activeGlobalEnvironmentUid = globalEnvironmentUid;
        }
      } else {
        state.activeGlobalEnvironmentUid = null;
      }
    },
    _deleteGlobalEnvironment: (state, action: PayloadAction<any>) => {
      const { environmentUid: uid } = action.payload;
      if (uid) {
        state.globalEnvironments = state.globalEnvironments.filter((env) => env?.uid !== uid);
        if (uid === state.activeGlobalEnvironmentUid) {
          state.activeGlobalEnvironmentUid = null;
        }
      }
    },
    setGlobalEnvironmentDraft: (state, action: PayloadAction<any>) => {
      const { environmentUid, variables } = action.payload;
      state.globalEnvironmentDraft = { environmentUid, variables };
    },
    clearGlobalEnvironmentDraft: (state) => {
      state.globalEnvironmentDraft = null;
    }
  }
});

export const {
  updateGlobalEnvironments,
  _addGlobalEnvironment,
  _saveGlobalEnvironment,
  _renameGlobalEnvironment,
  _copyGlobalEnvironment,
  _selectGlobalEnvironment,
  _deleteGlobalEnvironment,
  setGlobalEnvironmentDraft,
  clearGlobalEnvironmentDraft
} = globalEnvironmentsSlice.actions;

const getWorkspaceContext = (state: any) => {
  const workspaceUid = state.workspaces?.activeWorkspaceUid;
  const workspace = state.workspaces?.workspaces?.find((w: any) => w.uid === workspaceUid);
  return { workspaceUid, workspacePath: workspace?.pathname };
};

export const addGlobalEnvironment = ({
  name,
  variables = []
}: any): AppThunk => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const uid = uuid();
    const environment = { name, uid, variables };
    const { ipcRenderer } = window;
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);

    environmentSchema
      .validate(environment)
      .then(() => ipcRenderer.invoke('renderer:create-global-environment', { name, uid, variables, workspaceUid, workspacePath }))
      .then((result: any) => {
        const finalUid = result?.uid || uid;
        return dispatch(selectGlobalEnvironment({ environmentUid: finalUid }));
      })
      .then(resolve)
      .catch(reject);
  });
};

export const copyGlobalEnvironment = ({
  name,
  environmentUid: baseEnvUid
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);
    const globalEnvironments = state.globalEnvironments.globalEnvironments;
    const baseEnv = globalEnvironments?.find((env: any) => env?.uid == baseEnvUid);
    if (!baseEnv) {
      return reject(new Error('Base environment not found'));
    }
    const uid = uuid();
    const environment = { uid, name, variables: baseEnv.variables };
    const { ipcRenderer } = window;

    environmentSchema
      .validate(environment)
      .then(() => ipcRenderer.invoke('renderer:create-global-environment', { uid, name, variables: baseEnv.variables, workspaceUid, workspacePath }))
      .then(resolve)
      .catch(reject);
  });
};

export const renameGlobalEnvironment = ({
  name: newName,
  environmentUid
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);
    const globalEnvironments = state.globalEnvironments.globalEnvironments;
    const environment = globalEnvironments?.find((env: any) => env?.uid == environmentUid);
    if (!environment) {
      return reject(new Error('Environment not found'));
    }
    environmentSchema
      .validate(environment)
      .then(() => ipcRenderer.invoke('renderer:rename-global-environment', { name: newName, environmentUid, workspaceUid, workspacePath }))
      .then(resolve)
      .catch(reject);
  });
};

export const saveGlobalEnvironment = ({
  variables,
  environmentUid
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);
    const globalEnvironments = state.globalEnvironments.globalEnvironments;
    let environment = globalEnvironments?.find((env: any) => env?.uid == environmentUid);
    if (!environment) {
      const activeUid = state.globalEnvironments?.activeGlobalEnvironmentUid;
      const activeEnv = globalEnvironments?.find((env: any) => env?.uid == activeUid);
      if (activeEnv) {
        environment = activeEnv;
        environmentUid = activeEnv.uid;
      }
    }

    if (!environment) {
      return reject(new Error('Environment not found'));
    }

    const environmentToSave = { ...environment, variables };
    const { ipcRenderer } = window;

    environmentSchema
      .validate(environmentToSave)
      .then(() => ipcRenderer.invoke('renderer:save-global-environment', {
        environmentUid,
        variables,
        workspaceUid,
        workspacePath
      }))
      .then(resolve)
      .catch(reject);
  });
};

export const selectGlobalEnvironment = ({
  environmentUid
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);

    ipcRenderer
      .invoke('renderer:select-global-environment', { environmentUid, workspaceUid, workspacePath })
      .then(resolve)
      .catch(reject);
  });
};

export const deleteGlobalEnvironment = ({
  environmentUid
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);

    ipcRenderer
      .invoke('renderer:delete-global-environment', { environmentUid, workspaceUid, workspacePath })
      .then(resolve)
      .catch(reject);
  });
};

export const globalEnvironmentsUpdateEvent = ({
  globalEnvironmentVariables
}: any): AppThunk => (_dispatch, getState) => {
  return new Promise<void>((resolve, reject) => {
    const { ipcRenderer } = window;
    if (!globalEnvironmentVariables) resolve();

    const state = getState();
    const { workspaceUid, workspacePath } = getWorkspaceContext(state);
    const globalEnvironments = state?.globalEnvironments?.globalEnvironments || [];
    const environmentUid = state?.globalEnvironments?.activeGlobalEnvironmentUid;
    const environment = globalEnvironments?.find((env: any) => env?.uid == environmentUid);

    if (!environment || !environmentUid) {
      return resolve();
    }

    // "globalEnvironmentVariables" is the full set of enabled global variables after the script ran,
    // so an enabled variable absent from it was deleted (bru.deleteGlobalEnvVar) and is dropped.
    let variables = applyScriptVars(cloneDeep(environment?.variables), globalEnvironmentVariables, null, {
      newVarDefaults: { type: 'text', secret: false }
    }) as any[];

    // Script values are native; record the data type so serialization emits the matching `@type`
    // annotation. 'string' is the implicit default, so it is dropped.
    const modifiedKeys = getScriptModifiedKeys(globalEnvironmentVariables, null);
    variables.forEach((v: any) => {
      if (!modifiedKeys.has(v.name)) return;
      const inferred = getDataTypeFromValue(globalEnvironmentVariables[v.name]);
      if (inferred === 'string') {
        delete v.dataType;
      } else {
        v.dataType = inferred;
      }
    });

    const environmentToSave = { ...environment, variables };

    environmentSchema
      .validate(environmentToSave)
      .then(() => ipcRenderer.invoke('renderer:save-global-environment', {
        environmentUid,
        variables,
        workspaceUid,
        workspacePath
      }))
      .then(() => resolve())
      .catch(reject);
  });
};

export default globalEnvironmentsSlice.reducer;
