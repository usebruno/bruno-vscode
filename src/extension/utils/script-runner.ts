
import { ScriptRuntime, VarsRuntime, TestRuntime, AssertRuntime, ScriptResult, TestResult, VarsResult, formatErrorWithContextV2 } from '@usebruno/js';
import get from 'lodash/get';
import isEqual from 'lodash/isEqual';
import { sendToWebview, broadcastToAllWebviews } from '../ipc/handlers';
import { setRuntimeVariables } from '../store/runtime-variables';
import logsStore, { LogLevel } from '../store/logs';
import { clearOauth2Credentials, oauth2Store, getStoredOauth2Credentials, hasPendingCredentialWrite, waitForCredentialPersistence } from './oauth2';
import { stateManager } from '../webview/state-manager';
import type { ScriptErrorContext } from '@bruno-types';

const decomment = (script: string): string => {
  if (!script) return '';
  return script;
};

interface ScriptContext {
  signal?: AbortSignal;
  collectionUid: string;
  collectionPath: string;
  collectionName?: string;
  itemUid: string;
  requestUid: string;
  envVars: Record<string, unknown>;
  runtimeVariables: Record<string, unknown>;
  processEnvVars: Record<string, string>;
  scriptingConfig?: {
    runtime?: string;
  };
  // Optional callback for bru.runRequest() support
  runRequestByItemPathname?: (relativeItemPathname: string) => Promise<unknown>;
}

interface ScriptRunResult {
  success: boolean;
  skipRequest?: boolean;
  stopExecution?: boolean;
  nextRequestName?: string;
  envVariables?: Record<string, unknown> | null;
  runtimeVariables?: Record<string, unknown> | null;
  collectionVariables?: Record<string, unknown> | null;
  globalEnvironmentVariables?: Record<string, unknown> | null;
  error?: string;
  errorContext?: ScriptErrorContext | null;
}

interface TestRunResult {
  success: boolean;
  results: Array<{
    uid: string;
    description: string;
    passed: boolean;
    error?: string;
  }>;
  stopExecution?: boolean;
  error?: string;
  errorContext?: ScriptErrorContext | null;
}

interface ScriptError extends Error {
  partialResults?: {
    envVariables?: Record<string, unknown>;
    runtimeVariables?: Record<string, unknown>;
    collectionVariables?: unknown;
    globalEnvironmentVariables?: unknown;
    results?: TestRunResult['results'];
  };
}

const createConsoleLogHandler = (collectionUid: string, requestUid: string, signal?: AbortSignal) => {
  return (type: string, args: unknown[]) => {
    if (signal?.aborted) return;
    sendToWebview('main:console-log', {
      type,
      args,
      collectionUid,
      requestUid
    });
    logsStore.addLog(type as LogLevel, args);
  };
};

const emitScriptTestResults = (
  channel: 'main:pre-request-test-results' | 'main:post-response-test-results',
  results: TestRunResult['results'] | undefined,
  context: ScriptContext
): void => {
  if (context.signal?.aborted || !results?.length) return;

  sendToWebview(channel, {
    results,
    requestUid: context.requestUid,
    collectionUid: context.collectionUid,
    itemUid: context.itemUid
  });
};

const emitScriptVariableUpdates = (
  result: {
    envVariables?: Record<string, unknown>;
    runtimeVariables?: Record<string, unknown>;
    collectionVariables?: unknown;
    globalEnvironmentVariables?: unknown;
  },
  context: ScriptContext,
  envVarsBefore?: Record<string, unknown>
): void => {
  if (context.signal?.aborted) return;

  broadcastToAllWebviews('main:script-environment-update', {
    envVariables: result.envVariables,
    runtimeVariables: result.runtimeVariables,
    requestUid: context.requestUid,
    collectionUid: context.collectionUid
  });

  if (result.runtimeVariables) {
    setRuntimeVariables(context.collectionUid, result.runtimeVariables);
    broadcastToAllWebviews('main:runtime-variables-update', {
      collectionUid: context.collectionUid,
      runtimeVariables: result.runtimeVariables
    });
  }

  if (result.envVariables && !isEqual(result.envVariables, envVarsBefore)) {
    sendToWebview('main:persistent-env-variables-update', {
      persistentEnvVariables: result.envVariables,
      collectionUid: context.collectionUid
    });
  }

  if (result.collectionVariables) {
    broadcastToAllWebviews('main:collection-variables-update', {
      collectionVariables: result.collectionVariables,
      collectionUid: context.collectionUid
    });
  }

  if (result.globalEnvironmentVariables) {
    broadcastToAllWebviews('main:global-environment-variables-update', {
      globalEnvironmentVariables: result.globalEnvironmentVariables
    });
  }
};

/** The request fields that bru.resetOauth2Credential() clears. */
export interface OAuth2CredentialRequest {
  oauth2Credentials?: { credentialsId?: string } | null;
  oauth2CredentialVariables?: Record<string, unknown>;
}

const resetOauth2Credentials = async (credentialIds: string[], request: OAuth2CredentialRequest, context: ScriptContext): Promise<string | undefined> => {
  const { collectionUid } = context;
  let failure: string | undefined;
  for (const credentialsId of new Set(credentialIds)) {
    // Finish reconciling a write already in flight, but never start another
    // reset on behalf of a request the user has stopped.
    if (context.signal?.aborted) break;
    const before = oauth2Store.credentialUrls(collectionUid, credentialsId);
    const saved = await clearOauth2Credentials({ collectionUid, credentialsId });
    // A new grant may have been queued behind the reset. Reconcile only
    // acknowledged state before notifying the editors.
    const affected = new Set([...(before ?? []), ...(oauth2Store.credentialUrls(collectionUid, credentialsId) ?? [])]);
    for (const url of affected) {
      const key = { collectionUid, credentialsId, url };
      while (hasPendingCredentialWrite(key)) {
        await waitForCredentialPersistence(key);
      }
    }
    const current = oauth2Store.credentialUrls(collectionUid, credentialsId);
    if (!saved || !current) {
      failure = 'Unable to clear OAuth2 credentials';
    }
    if (!current) {
      continue;
    }
    // A grant issued during persistence belongs to a later version. Never
    // send a wildcard clear when the host has replacement credentials.
    const removed = current.size ? [...(before ?? [])].filter((url) => !current.has(url)) : [undefined];
    for (const view of stateManager.collectionWebviews(collectionUid)) {
      for (const url of removed) {
        stateManager.sendTo(view, 'main:credentials-clear', { collectionUid, credentialsId, url });
      }
      // Retained URLs can now contain an independently issued replacement.
      // Publish confirmed credentials without old request diagnostics.
      for (const url of current) {
        const key = { collectionUid, credentialsId, url };
        const credentials = getStoredOauth2Credentials(key);
        if (credentials) {
          stateManager.sendTo(view, 'main:credentials-update', { ...key, credentials, credentialsRetained: false });
        }
      }
    }
    if (request.oauth2Credentials?.credentialsId === credentialsId) {
      request.oauth2Credentials = null;
    }
    const prefix = `$oauth2.${credentialsId}.`;
    const credentialVariables = request.oauth2CredentialVariables || {};
    for (const key of Object.keys(credentialVariables)) {
      if (key.startsWith(prefix)) {
        delete credentialVariables[key];
      }
    }
  }

  return failure;
};

export const runPreRequestScript = async (
  request: OAuth2CredentialRequest,
  context: ScriptContext
): Promise<ScriptRunResult> => {
  const script = get(request, 'script.req', '') as string;

  if (!script || !script.length) {
    return { success: true };
  }

  // The runtime mutates envVars in place; snapshot first to detect script-made env changes.
  const envVarsBefore = { ...context.envVars };

  try {
    const scriptRuntime = new ScriptRuntime({
      runtime: context.scriptingConfig?.runtime
    });

    const onConsoleLog = createConsoleLogHandler(context.collectionUid, context.requestUid, context.signal);

    const result = await scriptRuntime.runRequestScript(
      decomment(script),
      request,
      context.envVars,
      context.runtimeVariables,
      context.collectionPath,
      onConsoleLog,
      context.processEnvVars,
      context.scriptingConfig,
      undefined, // historyLogger
      undefined, // secretVariables
      context.runRequestByItemPathname,
      context.collectionName
    );

    emitScriptVariableUpdates(result, context, envVarsBefore);
    const resetError = await resetOauth2Credentials(result.oauth2CredentialsToReset ?? [], request, context);

    emitScriptTestResults('main:pre-request-test-results', (result as any).results, context);

    return {
      success: !resetError,
      ...(resetError && { error: resetError }),
      skipRequest: result.skipRequest,
      stopExecution: result.stopExecution,
      nextRequestName: result.nextRequestName,
      envVariables: result.envVariables,
      runtimeVariables: result.runtimeVariables,
      collectionVariables: result.collectionVariables,
      globalEnvironmentVariables: result.globalEnvironmentVariables
    };
  } catch (error) {
    const err = error as ScriptError;
    if (err.partialResults) {
      emitScriptVariableUpdates(err.partialResults, context, envVarsBefore);
      emitScriptTestResults('main:pre-request-test-results', err.partialResults.results, context);
    }
    return {
      success: false,
      error: err.message,
      errorContext: formatErrorWithContextV2(err, 'pre-request', get(request, 'script.reqMetadata'), context.collectionPath),
      envVariables: err.partialResults?.envVariables,
      runtimeVariables: err.partialResults?.runtimeVariables as Record<string, unknown> | undefined
    };
  }
};

/** Set on the request by `req.onFail(fn)`; bruno-js wraps it to return the script's variable state. */
export type OnFailHandler = (error: unknown) => Promise<ScriptResult | undefined>;

export const runOnFailHandler = async (
  request: { onFailHandler?: OnFailHandler },
  error: unknown,
  errorMessage: string,
  context: ScriptContext
): Promise<string> => {
  const handler = request.onFailHandler;
  if (typeof handler !== 'function') {
    return errorMessage;
  }

  const envVarsBefore = { ...context.envVars };
  try {
    const result = await handler(error);
    if (result) {
      emitScriptVariableUpdates(result, context, envVarsBefore);
    }
    return errorMessage;
  } catch (handlerError) {
    console.error('Error executing onFail handler', handlerError);
    return `1. Request failed: ${errorMessage}\n2. Error executing onFail handler: ${(handlerError as Error)?.message || 'Unknown error'}`;
  }
};

export const runPostResponseVars = (
  request: unknown,
  response: unknown,
  context: ScriptContext
): VarsResult | null => {
  const postResponseVars = get(request, 'vars.res', []);

  if (!postResponseVars || !postResponseVars.length) {
    return null;
  }

  try {
    const varsRuntime = new VarsRuntime({
      runtime: context.scriptingConfig?.runtime
    });

    const envVarsBefore = { ...context.envVars };
    const result = varsRuntime.runPostResponseVars(
      postResponseVars,
      request,
      response,
      context.envVars,
      context.runtimeVariables,
      context.collectionPath,
      context.processEnvVars
    );

    if (result) {
      emitScriptVariableUpdates(result, context, envVarsBefore);

      if (result.error) {
        sendToWebview('main:display-error', { error: result.error });
      }
    }

    return result;
  } catch (error) {
    const err = error as Error;
    sendToWebview('main:display-error', { error: err.message });
    return { error: err.message };
  }
};

export const runPostResponseScript = async (
  request: OAuth2CredentialRequest,
  response: unknown,
  context: ScriptContext
): Promise<ScriptRunResult> => {
  const script = get(request, 'script.res', '') as string;

  if (!script || !script.length) {
    return { success: true };
  }

  const envVarsBefore = { ...context.envVars };

  try {
    const scriptRuntime = new ScriptRuntime({
      runtime: context.scriptingConfig?.runtime
    });

    const onConsoleLog = createConsoleLogHandler(context.collectionUid, context.requestUid, context.signal);

    const result = await scriptRuntime.runResponseScript(
      decomment(script),
      request,
      response,
      context.envVars,
      context.runtimeVariables,
      context.collectionPath,
      onConsoleLog,
      context.processEnvVars,
      context.scriptingConfig,
      undefined, // historyLogger
      undefined, // secretVariables
      context.runRequestByItemPathname,
      context.collectionName
    );

    emitScriptVariableUpdates(result, context, envVarsBefore);
    const resetError = await resetOauth2Credentials(result.oauth2CredentialsToReset ?? [], request, context);

    emitScriptTestResults('main:post-response-test-results', (result as any).results, context);

    return {
      success: !resetError,
      ...(resetError && { error: resetError }),
      stopExecution: result.stopExecution,
      nextRequestName: result.nextRequestName,
      envVariables: result.envVariables,
      runtimeVariables: result.runtimeVariables,
      collectionVariables: result.collectionVariables,
      globalEnvironmentVariables: result.globalEnvironmentVariables
    };
  } catch (error) {
    const err = error as ScriptError;
    if (err.partialResults) {
      emitScriptVariableUpdates(err.partialResults, context, envVarsBefore);
      emitScriptTestResults('main:post-response-test-results', err.partialResults.results, context);
    }
    return {
      success: false,
      error: err.message,
      errorContext: formatErrorWithContextV2(err, 'post-response', get(request, 'script.resMetadata'), context.collectionPath),
      envVariables: err.partialResults?.envVariables,
      runtimeVariables: err.partialResults?.runtimeVariables as Record<string, unknown> | undefined
    };
  }
};

export const runTests = async (
  request: unknown,
  response: unknown,
  context: ScriptContext
): Promise<TestRunResult> => {
  const testsScript = get(request, 'tests', '') as string;

  if (!testsScript || !testsScript.length) {
    return { success: true, results: [] };
  }

  const envVarsBefore = { ...context.envVars };

  try {
    const testRuntime = new TestRuntime({
      runtime: context.scriptingConfig?.runtime
    });

    const onConsoleLog = createConsoleLogHandler(context.collectionUid, context.requestUid, context.signal);

    const result = await testRuntime.runTests(
      decomment(testsScript),
      request,
      response,
      context.envVars,
      context.runtimeVariables,
      context.collectionPath,
      onConsoleLog,
      context.processEnvVars,
      context.scriptingConfig,
      undefined, // historyLogger
      undefined, // secretVariables
      context.runRequestByItemPathname,
      context.collectionName
    );

    if (context.signal?.aborted) return { success: false, results: [] };
    emitScriptVariableUpdates(result, context, envVarsBefore);

    sendToWebview('main:test-results', {
      results: result.results,
      requestUid: context.requestUid,
      collectionUid: context.collectionUid,
      itemUid: context.itemUid
    });

    return {
      success: true,
      results: result.results,
      stopExecution: result.stopExecution
    };
  } catch (error) {
    if (context.signal?.aborted) return { success: false, results: [] };
    const err = error as ScriptError;
    if (err.partialResults) {
      emitScriptVariableUpdates(err.partialResults, context, envVarsBefore);
    }

    const errorResults = [...(err.partialResults?.results || []), {
      uid: 'error',
      description: 'Test execution error',
      passed: false,
      status: 'fail',
      error: err.message
    }];

    sendToWebview('main:test-results', {
      results: errorResults,
      requestUid: context.requestUid,
      collectionUid: context.collectionUid,
      itemUid: context.itemUid
    });

    return {
      success: false,
      results: errorResults,
      error: err.message,
      errorContext: formatErrorWithContextV2(err, 'test', get(request, 'testsMetadata'), context.collectionPath)
    };
  }
};

export const runAssertions = (
  request: unknown,
  response: unknown,
  context: ScriptContext
): { results: Array<unknown> } => {
  const assertions = get(request, 'assertions', []);

  if (!assertions || !assertions.length) {
    return { results: [] };
  }

  try {
    const assertRuntime = new AssertRuntime({
      runtime: context.scriptingConfig?.runtime
    });

    // AssertRuntime.runAssertions signature:
    // runAssertions(assertions, request, response, envVariables, runtimeVariables, processEnvVars, historyLogger, secretVariables)
    // assertRuntime.runAssertions returns an array of assertion results directly
    const assertionResults = assertRuntime.runAssertions(
      assertions,
      request,
      response,
      context.envVars,
      context.runtimeVariables,
      context.processEnvVars
    );

    sendToWebview('main:assertion-results', {
      results: assertionResults,
      requestUid: context.requestUid,
      collectionUid: context.collectionUid,
      itemUid: context.itemUid
    });

    return { results: assertionResults as unknown[] };
  } catch (error) {
    const err = error as Error;
    return {
      results: [{
        uid: 'error',
        lhsExpr: 'assertion',
        rhsExpr: 'error',
        operator: 'error',
        error: err.message,
        status: 'fail'
      }]
    };
  }
};
