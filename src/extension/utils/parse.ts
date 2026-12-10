import { stripDirtyMarker } from './dirty-marker';
import { load } from 'js-yaml';

const { bruToJsonV2 } = require('@usebruno/lang') as {
  bruToJsonV2: (source: string) => { meta?: { timeout?: string | number } };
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
 * The pinned parsers supply zero when an HTTP request has settings but omits
 * timeout. Recover inheritance from the source before the value reaches the
 * request builder; a deliberate numeric zero remains unlimited.
 */
const restoreOmittedTimeout = (source: string, format: string | undefined, item: any): any => {
  if (!['http-request', 'graphql-request'].includes(item?.type) || item.settings?.timeout !== 0) {
    return item;
  }
  if (format === 'yml') {
    const raw = load(source) as { settings?: { timeout?: unknown } } | undefined;
    if (raw?.settings?.timeout === 0) {
      return item;
    }
    // The filestore serializer materializes an omitted YAML timeout as zero.
    // Use the explicit inheritance sentinel, which survives serialization.
    return { ...item, settings: { ...item.settings, timeout: 'inherit' } };
  } else {
    // The shared grammar's meta and settings tags accept the same dictionary,
    // but meta preserves raw keys without defaulting timeout. For this probe
    // only, move settings into meta and move the original meta out of its way.
    // Embedded occurrences remain inside their original grammar blocks.
    // This performs at most one extra full parse, independent of candidate count.
    const probeSource = source.replace(/\b(meta|settings)(?=[ \t]*\{)/g,
      (_match, tag: string) => tag === 'settings' ? 'meta' : 'app');
    const timeout = bruToJsonV2(probeSource).meta?.timeout;
    if (timeout !== undefined && parseInt(String(timeout), 10) === 0) {
      return item;
    }
  }

  const { timeout: _omitted, ...settings } = item.settings;

  return { ...item, settings };
};

export const parseRequest = (content: string, options?: ParseOptions): any => {
  const source = stripDirtyMarker(content);

  return restoreOmittedTimeout(source, options?.format, parseRequestFile(source, options));
};

export const parseRequestViaWorker = async (content: string, options?: ParseOptions): Promise<any> => {
  const source = stripDirtyMarker(content);

  return restoreOmittedTimeout(source, options?.format, await parseRequestFileViaWorker(source, options));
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
