import { stripDirtyMarker } from './dirty-marker';
import { join } from 'path';
import { Worker } from 'worker_threads';

const { hasExplicitZeroTimeout } = require('./parse-timeout-probe.js') as {
  hasExplicitZeroTimeout: (source: string, format?: string) => boolean;
};

const {
  parseRequest: parseRequestFile,
  parseRequestViaWorker: parseRequestFileViaWorker,
  parseCollection: parseCollectionFile,
  parseFolder: parseFolderFile,
  parseEnvironment: parseEnvironmentFile
} = require('@usebruno/filestore');

interface ParseOptions {
  format?: string;
  filename?: string;
}

interface ParsedRequest {
  request?: {
    body?: {
      json?: string;
      text?: string;
      xml?: string;
      sparql?: string;
      graphql?: {
        query?: string;
      };
    };
  };
}

// Collection files go through these wrappers so a marker persisted by an older build still
// parses. See dirty-marker.ts.
/**
 * The pinned parsers supply zero when settings omit timeout. Preserve the
 * user's explicit zero, and distinguish it from the inherited default.
 */
const needsTimeoutRecovery = (item: any): boolean =>
  ['http-request', 'graphql-request'].includes(item?.type) && item.settings?.timeout === 0;

const restoreOmittedTimeout = (format: string | undefined, item: any, explicitZero: boolean): any => {
  if (explicitZero) {
    return item;
  }
  if (format === 'yml') {
    // The shared serializer materializes omission as zero. Keep the sentinel.
    return { ...item, settings: { ...item.settings, timeout: 'inherit' } };
  }
  const { timeout: _omitted, ...settings } = item.settings;

  return { ...item, settings };
};

// The shared worker returns a defaulted item, losing raw timeout presence.
// Serialize only the exceptional recovery probes on a reusable worker; the
// normal shared parsing lanes remain unchanged. Retire it when idle.
const PROBE_WORKER_IDLE_MS = 30_000;
let probeWorker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let probeQueue: Promise<void> = Promise.resolve();

const retireWorker = (worker: Worker): void => {
  if (probeWorker === worker) {
    probeWorker = undefined;
    clearTimeout(idleTimer);
  }
  void worker.terminate().catch(() => undefined);
};

const getProbeWorker = (): Worker => {
  clearTimeout(idleTimer);
  if (!probeWorker) {
    const worker = new Worker(join(__dirname, 'parse-timeout-worker.js'));
    probeWorker = worker;
    // Also observe infrastructure failures between tasks.
    worker.on('error', () => {
      if (probeWorker === worker) probeWorker = undefined;
    });
    worker.on('exit', () => {
      if (probeWorker === worker) probeWorker = undefined;
    });
  }

  return probeWorker;
};

const probeTimeoutViaWorker = (source: string, format?: string): Promise<boolean> => {
  const result = probeQueue.then(async () => {
    const worker = getProbeWorker();
    worker.ref();
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const cleanup = () => {
          worker.off('message', onMessage);
          worker.off('error', onError);
          worker.off('exit', onExit);
        };
        const onMessage = (message: { explicitZero?: boolean; error?: string }) => {
          cleanup();
          if (typeof message.explicitZero === 'boolean') {
            resolve(message.explicitZero);
          } else {
            reject(new Error(message.error || 'Timeout recovery worker returned no result'));
          }
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onExit = () => onError(new Error('Timeout recovery worker exited before returning a result'));
        worker.once('message', onMessage);
        worker.once('error', onError);
        worker.once('exit', onExit);
        try {
          worker.postMessage({ source, format });
        } catch (error) {
          onError(error instanceof Error ? error : new Error('Unable to send timeout recovery task'));
        }
      });
    } catch (error) {
      retireWorker(worker);
      throw error;
    } finally {
      if (probeWorker === worker) {
        worker.unref();
        idleTimer = setTimeout(() => retireWorker(worker), PROBE_WORKER_IDLE_MS);
        idleTimer.unref();
      }
    }
  });
  probeQueue = result.then(() => undefined, () => undefined);

  return result;
};

export const parseRequest = (content: string, options?: ParseOptions): any => {
  const source = stripDirtyMarker(content);
  const item = parseRequestFile(source, options);
  if (!needsTimeoutRecovery(item)) return item;

  return restoreOmittedTimeout(options?.format, item, hasExplicitZeroTimeout(source, options?.format));
};

export const parseRequestViaWorker = async (content: string, options?: ParseOptions): Promise<any> => {
  const source = stripDirtyMarker(content);
  const item = await parseRequestFileViaWorker(source, options);
  if (!needsTimeoutRecovery(item)) return item;

  // Never reparse a full document on the extension host after the shared worker.
  return restoreOmittedTimeout(options?.format, item, await probeTimeoutViaWorker(source, options?.format));
};

export const parseCollection = (content: string, options?: ParseOptions): any =>
  parseCollectionFile(stripDirtyMarker(content), options);

export const parseFolder = (content: string, options?: ParseOptions): any =>
  parseFolderFile(stripDirtyMarker(content), options);

export const parseEnvironment = (content: string, options?: ParseOptions): any =>
  parseEnvironmentFile(stripDirtyMarker(content), options);

export async function parseLargeRequestWithRedaction(bruContent: string): Promise<ParsedRequest> {
  try {
    return await parseRequestViaWorker(bruContent) as ParsedRequest;
  } catch (err) {
    console.warn('Worker parsing failed, falling back to sync:', err);
    return parseRequest(bruContent) as ParsedRequest;
  }
}
