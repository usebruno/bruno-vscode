import childProcess from 'child_process';
import { isAbsolute, join } from 'path';
import type { AwsV4Config } from './awsv4auth-helper';

type ProfileCredentials = Pick<AwsV4Config, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>;

// Preserve the previous helper budget as an outer bound on one shared SDK
// lookup. The public provider has no AbortSignal for credential_process.
const PROFILE_TIMEOUT_MS = 30_000;
// Retain the existing Windows cleanup budget so a stalled taskkill does
// not block settlement after the SDK process itself has exited.
const TASKKILL_TIMEOUT_MS = 5000;

const workerFailure = () => Object.assign(new Error('AWS profile worker failed'), { code: 'EAWSPROFILE' });

const activeWorkers = new Set<() => void>();
let acceptingLookups = true;

export const activateAwsProfileWorkers = (): void => {
  acceptingLookups = true;
};

export const disposeAwsProfileWorkers = (): void => {
  acceptingLookups = false;
  for (const stop of activeWorkers) {
    stop();
  }
};

export const lookupAwsProfile = (
  options: { profile: string; ignoreCache: true }, onTimeout: () => void
): Promise<ProfileCredentials> =>
  new Promise((resolve, reject) => {
    const expiresAt = performance.now() + PROFILE_TIMEOUT_MS;
    const windows = process.platform === 'win32';
    const systemRoot = process.env.SystemRoot;
    // Never start a worker if its process tree cannot be stopped safely.
    if (!acceptingLookups || (windows && (!systemRoot || !isAbsolute(systemRoot)))) {
      reject(workerFailure());

      return;
    }
    let child: childProcess.ChildProcess;
    try {
      child = childProcess.fork(join(__dirname, 'aws-profile.js'), [], {
        detached: !windows,
        execArgv: [],
        env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
    } catch {
      reject(workerFailure());

      return;
    }
    let credentials: ProfileCredentials | 'provider-error' | undefined;
    let failed = false;
    let stopping: Promise<void> | undefined;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stop = (canRetry: boolean) => {
      const pid = child.pid;
      if (closed || !pid || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      // The SDK runs inside the process we own, so a shell exiting before
      // its helper does not make us lose the root of the lookup.
      if (windows && systemRoot) {
        const taskkill = join(systemRoot, 'System32', 'taskkill.exe');
        stopping = new Promise<void>((done) => {
          const finish = (error: unknown) => {
            // Retry a failed tree stop once, after the same cleanup interval.
            if (error && canRetry && !closed) {
              retry = setTimeout(() => stop(false), TASKKILL_TIMEOUT_MS);
            }
            done();
          };
          try {
            childProcess.execFile(taskkill, ['/PID', String(pid), '/T', '/F'], {
              windowsHide: true, timeout: TASKKILL_TIMEOUT_MS
            }, finish);
          } catch (error) {
            finish(error);
          }
        });
      } else if (!windows) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Never kill only the parent or release its slot on a failed stop.
          // Wait for the actual close, just as for a failed taskkill.
        }
      }
    };
    let stopRequested = false;
    const requestStop = () => {
      if (!stopRequested) {
        stopRequested = true;
        stop(true);
      }
    };
    const dispose = () => {
      failed = true;
      requestStop();
    };
    activeWorkers.add(dispose);
    let timedOut = false;
    const expire = () => {
      if (!timedOut) {
        timedOut = true;
        failed = true;
        onTimeout();
      }
    };
    const timer = setTimeout(() => {
      expire();
      requestStop();
    }, Math.max(0, Math.ceil(expiresAt - performance.now())));
    child.once('message', (result: ProfileCredentials | 'provider-error') => { credentials = result; });
    child.on('error', () => { failed = true; });
    child.once('close', async (code) => {
      closed = true;
      if (performance.now() >= expiresAt) {
        expire();
      }
      clearTimeout(retry);
      clearTimeout(timer);
      await stopping;
      activeWorkers.delete(dispose);
      if (failed || code !== 0 || !credentials) {
        reject(workerFailure());
      } else if (credentials === 'provider-error') {
        reject(new Error('AWS profile lookup failed'));
      } else {
        resolve(credentials);
      }
    });
    try {
      child.send(options);
    } catch {
      failed = true;
      requestStop();
    }
  });
