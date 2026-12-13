
import * as fs from 'fs';
import * as path from 'path';
import * as tls from 'tls';
import { get } from 'lodash';
import { preferencesUtil } from '../../store/preferences';
import { getBrunoConfig } from '../../store/bruno-config';
import { interpolateString, InterpolationOptions } from './interpolate-string';
import { waitForProxyResolution, withLocalReadSlot } from './request-lifecycle';
import type { ProxyConfig } from './proxy-utils';

// The shared converter handles legacy collection proxy/auth settings.
const { transformProxyConfig } = require('@usebruno/requests') as {
  transformProxyConfig: (config: object) => object;
};

interface Collection {
  promptVariables?: Record<string, string>;
}

interface Request {
  url?: string;
  collectionVariables?: Record<string, unknown>;
  folderVariables?: Record<string, unknown>;
  requestVariables?: Record<string, unknown>;
}

export interface CACertificatesCount {
  system: number;
  root: number;
  custom: number;
  extra: number;
}

interface HttpsAgentFields {
  keepAlive: boolean;
  rejectUnauthorized?: boolean;
  caCertificatesCount?: CACertificatesCount;
  ca?: string;
  cert?: Buffer;
  key?: Buffer;
  pfx?: Buffer;
  passphrase?: string;
}

interface CertsAndProxyConfigParams {
  signal?: AbortSignal;
  collectionUid: string;
  collection: Collection;
  request: Request;
  envVars: Record<string, unknown>;
  runtimeVariables: Record<string, unknown>;
  processEnvVars: Record<string, string>;
  collectionPath: string;
  globalEnvironmentVariables: Record<string, unknown>;
}

interface CertsAndProxyConfigResult {
  proxyMode: 'off' | 'on' | 'system';
  proxyConfig: ProxyConfig;
  httpsAgentRequestFields: HttpsAgentFields;
  interpolationOptions: InterpolationOptions;
  [key: string]: unknown;
}

interface CACertificatesOptions {
  caCertFilePath?: string;
  shouldKeepDefaultCerts?: boolean;
}

interface CACertificatesResult {
  caCertificates: string;
  caCertificatesCount: CACertificatesCount;
}

let systemCertsCache: string[] | undefined;

function getSystemCerts(): string[] {
  if (systemCertsCache) return systemCertsCache;

  try {
    // tls.getCACertificates is available in Node.js 20.13+
    if (typeof (tls as any).getCACertificates === 'function') {
      systemCertsCache = (tls as any).getCACertificates('system');
      return systemCertsCache || [];
    }
    return [];
  } catch (error) {
    console.warn('Failed to get system CA certificates:', error);
    return [];
  }
}

function certToString(cert: string | Buffer): string {
  return typeof cert === 'string'
    ? cert
    : Buffer.from(cert.buffer, cert.byteOffset, cert.byteLength).toString('utf8');
}

function mergeCA(...args: (string | string[])[]): string {
  const ca = new Set<string>();
  for (const item of args) {
    if (!item) continue;
    const caList = Array.isArray(item) ? item : [item];
    for (const cert of caList) {
      if (cert) {
        ca.add(certToString(cert));
      }
    }
  }
  return [...ca].join('\n');
}

// Share only concurrent reads. A caller can leave without aborting a file
// another request still needs. The slot follows native I/O through cleanup.
const certificateReads = new Map<string, { result: Promise<Buffer>; controller: AbortController; readers: number }>();

const readCertificate = async (file: string, signal?: AbortSignal): Promise<Buffer> => {
  signal?.throwIfAborted();
  let entry = certificateReads.get(file);
  if (!entry) {
    const controller = new AbortController();
    const result = withLocalReadSlot(() => fs.promises.readFile(file, { signal: controller.signal }));
    entry = { result, controller, readers: 0 };
    certificateReads.set(file, entry);
    const release = () => {
      if (certificateReads.get(file) === entry) {
        certificateReads.delete(file);
      }
    };
    void result.then(release, release);
  }
  entry.readers++;
  try {
    return await waitForProxyResolution(() => entry.result, signal);
  } finally {
    entry.readers--;
    if (!entry.readers && certificateReads.get(file) === entry) {
      certificateReads.delete(file);
      entry.controller.abort();
    }
  }
};

async function getNodeExtraCACerts(signal?: AbortSignal): Promise<string[]> {
  const extraCACertPath = process.env.NODE_EXTRA_CA_CERTS;
  if (!extraCACertPath) {
    return [];
  }

  try {
    const extraCACert = (await readCertificate(extraCACertPath, signal)).toString('utf8');

    return extraCACert.trim() ? [extraCACert] : [];
  } catch (err) {
    signal?.throwIfAborted();
    if ((err as NodeJS.ErrnoException)?.code === 'EBUSY') {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read NODE_EXTRA_CA_CERTS:', (err as Error).message);
    }

    return [];
  }
}

const getCACertificates = async (
  { caCertFilePath, shouldKeepDefaultCerts = true }: CACertificatesOptions, signal?: AbortSignal
): Promise<CACertificatesResult> => {
  const customCerts: string[] = [];
  if (caCertFilePath) {
    try {
      const customCert = (await readCertificate(caCertFilePath, signal)).toString('utf8');
      if (customCert.trim()) {
        customCerts.push(customCert);
      }
    } catch (err) {
      signal?.throwIfAborted();
      if ((err as NodeJS.ErrnoException)?.code === 'EBUSY') {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Invalid custom CA certificate path: ${caCertFilePath}`);
      }
      throw new Error(`Unable to load custom CA certificate: ${(err as Error).message}`);
    }
  }

  signal?.throwIfAborted();
  const includeDefaults = !caCertFilePath || shouldKeepDefaultCerts;
  const system = includeDefaults ? getSystemCerts() : [];
  const roots = includeDefaults ? [...tls.rootCertificates] : [];
  const extra = await getNodeExtraCACerts(signal);

  return {
    caCertificates: mergeCA(system, roots, customCerts, extra),
    caCertificatesCount: { system: system.length, root: roots.length, custom: customCerts.length, extra: extra.length }
  };
};

const snapshotProxy = (collectionProxy: unknown, globalProxy: ReturnType<typeof preferencesUtil.getGlobalProxyConfig>) => {
  // Proxy configuration
  let proxyMode: 'off' | 'on' | 'system' = 'off';
  let proxyConfig: ProxyConfig = {};

  // The shared legacy converter calls proxy.hasOwnProperty('enabled').
  // Forward only supported own fields so arbitrary JSON properties cannot
  // shadow that method. Keep legacy enabled separate from modern disabled.
  const collectionProxyFields = ['enabled', 'disabled', 'inherit', 'config', 'protocol', 'hostname', 'port', 'auth', 'bypassProxy'];
  const supportedProxy = collectionProxy && typeof collectionProxy === 'object'
    ? Object.fromEntries(Object.entries(collectionProxy).filter(([name]) => collectionProxyFields.includes(name)))
    : {};
  const collectionProxyConfig = transformProxyConfig(supportedProxy) as {
    disabled?: boolean;
    inherit?: boolean;
    config?: ProxyConfig;
  };

  const collectionProxyDisabled = get(collectionProxyConfig, 'disabled', false);
  const collectionProxyInherit = get(collectionProxyConfig, 'inherit', true);
  const collectionProxyConfigData = get(collectionProxyConfig, 'config', collectionProxyConfig);

  if (!collectionProxyDisabled && !collectionProxyInherit) {
    // Use collection-specific proxy
    proxyConfig = collectionProxyConfigData as ProxyConfig;
    proxyMode = 'on';
  } else if (!collectionProxyDisabled && collectionProxyInherit) {
    // Inherit from global preferences
    const globalDisabled = get(globalProxy, 'disabled', false);
    const globalInherit = get(globalProxy, 'inherit', false);
    const globalProxyConfigData = get(globalProxy, 'config', globalProxy);

    if (!globalDisabled && !globalInherit) {
      // Use global custom proxy
      proxyConfig = globalProxyConfigData as ProxyConfig;
      proxyMode = 'on';
    } else if (!globalDisabled && globalInherit) {
      // Use system proxy
      proxyMode = 'system';
    }
  }

  return {
    proxyMode,
    proxyConfig: {
      ...proxyConfig,
      ...(proxyConfig?.auth && { auth: { ...proxyConfig.auth } }),
      ...(Array.isArray(proxyConfig?.bypassProxy) && { bypassProxy: [...proxyConfig.bypassProxy] })
    }
  };
};

const getCertsAndProxyConfig = async ({
  signal,
  collectionUid,
  collection,
  request,
  envVars,
  runtimeVariables,
  processEnvVars,
  collectionPath,
  globalEnvironmentVariables
}: CertsAndProxyConfigParams): Promise<CertsAndProxyConfigResult> => {
  signal?.throwIfAborted();
  const httpsAgentRequestFields: HttpsAgentFields = { keepAlive: true };
  // Capture the route and its trust policy in the same turn. Both stores
  // can be updated while certificate files are loading.
  const brunoConfig = getBrunoConfig(collectionUid);
  const { proxyMode, proxyConfig } = snapshotProxy(brunoConfig.proxy, preferencesUtil.getGlobalProxyConfig());
  const clientCertificates = get(brunoConfig, 'clientCertificates.certs', []);
  const clientCertConfig = ((clientCertificates === '' ? [] : clientCertificates) as Array<{
    domain?: string;
    type?: string;
    certFilePath?: string;
    keyFilePath?: string;
    pfxFilePath?: string;
    passphrase?: string;
  }>).map((cert) => ({ ...cert }));

  if (preferencesUtil.shouldVerifyTls()) {
    // CAs only matter when verifying, so a stale custom CA path can't break requests with verification off.
    const caCertFilePath = preferencesUtil.shouldUseCustomCaCertificate()
      ? preferencesUtil.getCustomCaCertificateFilePath() ?? undefined
      : undefined;
    const { caCertificates, caCertificatesCount } = await getCACertificates({
      caCertFilePath,
      shouldKeepDefaultCerts: preferencesUtil.shouldKeepDefaultCaCertificates()
    }, signal);
    httpsAgentRequestFields.ca = caCertificates;
    httpsAgentRequestFields.caCertificatesCount = caCertificatesCount;
  } else {
    httpsAgentRequestFields.rejectUnauthorized = false;
  }

  signal?.throwIfAborted();
  const { promptVariables } = collection;
  const collectionVariables = request.collectionVariables || {};
  const folderVariables = request.folderVariables || {};
  const requestVariables = request.requestVariables || {};

  const interpolationOptions: InterpolationOptions = {
    globalEnvironmentVariables,
    collectionVariables,
    envVars,
    folderVariables,
    requestVariables,
    runtimeVariables,
    promptVariables,
    processEnvVars
  };

  for (const clientCert of clientCertConfig) {
    const domain = interpolateString(clientCert?.domain || '', interpolationOptions);
    const type = clientCert?.type || 'cert';

    if (domain) {
      const hostRegex = '^(https:\\/\\/|grpc:\\/\\/|grpcs:\\/\\/|ws:\\/\\/|wss:\\/\\/)?'
        + domain.replaceAll('.', '\\.').replaceAll('*', '.*');
      const requestUrl = interpolateString(request.url || '', interpolationOptions);

      if (requestUrl && requestUrl.match(hostRegex)) {
        if (type === 'cert') {
          try {
            let certFilePath = interpolateString(clientCert?.certFilePath || '', interpolationOptions);
            certFilePath = path.isAbsolute(certFilePath) ? certFilePath : path.join(collectionPath, certFilePath);
            let keyFilePath = interpolateString(clientCert?.keyFilePath || '', interpolationOptions);
            keyFilePath = path.isAbsolute(keyFilePath) ? keyFilePath : path.join(collectionPath, keyFilePath);

            httpsAgentRequestFields.cert = await readCertificate(certFilePath, signal);
            signal?.throwIfAborted();
            httpsAgentRequestFields.key = await readCertificate(keyFilePath, signal);
          } catch (err) {
            signal?.throwIfAborted();
            if ((err as NodeJS.ErrnoException)?.code === 'EBUSY') {
              throw err;
            }
            console.error('Error reading cert/key file', err);
            throw new Error('Error reading cert/key file' + err);
          }
        } else if (type === 'pfx') {
          try {
            let pfxFilePath = interpolateString(clientCert?.pfxFilePath || '', interpolationOptions);
            pfxFilePath = path.isAbsolute(pfxFilePath) ? pfxFilePath : path.join(collectionPath, pfxFilePath);
            httpsAgentRequestFields.pfx = await readCertificate(pfxFilePath, signal);
          } catch (err) {
            signal?.throwIfAborted();
            if ((err as NodeJS.ErrnoException)?.code === 'EBUSY') {
              throw err;
            }
            console.error('Error reading pfx file', err);
            throw new Error('Error reading pfx file' + err);
          }
        }
        httpsAgentRequestFields.passphrase = interpolateString(clientCert.passphrase || '', interpolationOptions);
        break;
      }
    }
  }

  return { proxyMode, proxyConfig, httpsAgentRequestFields, interpolationOptions };
};

export {
  getCertsAndProxyConfig,
  CertsAndProxyConfigParams,
  CertsAndProxyConfigResult,
  HttpsAgentFields,
  ProxyConfig
};
