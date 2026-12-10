import { stripDirtyMarker } from './dirty-marker';
import { load } from 'js-yaml';

const { bruToJsonV2 } = require('@usebruno/lang') as {
  bruToJsonV2: (source: string) => { settings?: { timeout?: number | string } };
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
  } else {
    // Use the existing Bru grammar to distinguish a real top-level settings
    // block from identical text inside a script, body or example. Inserting
    // an inherited default before the actual keys lets the grammar preserve
    // an explicit zero (including a quoted key) without a second grammar.
    const candidates = Array.from(source.matchAll(/settings[ \t]*\{/g));
    for (const candidate of candidates.reverse()) {
      const offset = candidate.index!;
      try {
        bruToJsonV2(source.slice(0, offset));
      } catch {
        continue;
      }
      const insert = offset + candidate[0].length;
      const probe = bruToJsonV2(source.slice(0, insert) + '\n  timeout: inherit\n' + source.slice(insert));
      if (probe.settings?.timeout === 0) {
        return item;
      }
      break;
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
