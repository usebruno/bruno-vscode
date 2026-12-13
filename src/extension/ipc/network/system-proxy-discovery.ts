import { isIPv6 } from 'net';
import childProcess from 'child_process';
import { constants } from 'fs';
import { open, readdir } from 'fs/promises';
import { join, win32 } from 'path';
import { createRequestDeadline, waitForRequestRead, withLocalReadSlot } from './request-lifecycle';
import type { SystemProxyConfig } from './proxy-utils';

// Isolate the OS discovery boundary so route/cache tests can use a controlled
// snapshot without stubbing the shared proxy-agent factory.
const { getSystemProxy } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
};

// null = executable proven absent; undefined = unsuccessful lookup (including timeout).
type ReadSetting = {
  (command: string, args: string[]): Promise<string | null | undefined>;
  monitorGnome?: () => { changed: () => boolean; close: () => void };
};
const readSetting = (timeout: number): ReadSetting => (command, args) =>
  new Promise((resolve) => {
    childProcess.execFile(command, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? (error.code === 'ENOENT' ? null : undefined) : stdout);
    });
  });
// A final poll of either desktop still leaves the other one unobserved.
// Invalidate the candidate if GNOME changes during the last KDE reads.
// A monitor that exits early also cannot vouch for the snapshot.
const monitorGnome = () => {
  const child = childProcess.spawn('gsettings', ['monitor', 'org.gnome.system.proxy'], {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, killSignal: 'SIGKILL'
  });
  let changed = false;
  const invalidate = () => { changed = true; };
  child.once('error', invalidate);
  child.once('exit', invalidate);
  child.stdout.on('data', invalidate);
  child.stdout.on('error', invalidate);
  child.stdout.once('end', invalidate);

  return {
    changed: () => changed || child.exitCode !== null || child.signalCode !== null,
    close: () => { child.kill('SIGKILL'); }
  };
};
const readNativeSetting = Object.assign(readSetting(1500), { monitorGnome });
// Match the shared Windows discovery's per-command budget.
const readWindowsCommand = readSetting(10_000);
const readWindowsProxySetting: ReadSetting = async (command, args) => {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) {
    return undefined;
  }
  const executable = command === 'powershell.exe'
    ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', command)
    : win32.join(root, 'System32', command + '.exe');

  return readWindowsCommand(executable, args);
};

export type PacProvider = 'wininet' | 'linux' | 'macos' | 'unknown';

const registrySuffix = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const registryScopes = {
  user: { path: 'HKCU\\' + registrySuffix, header: 'HKEY_CURRENT_USER\\' + registrySuffix },
  machine: { path: 'HKLM\\' + registrySuffix, header: 'HKEY_LOCAL_MACHINE\\' + registrySuffix }
};
// A missing policy is normal; reg.exe uses the same exit code for missing
// values and other lookup failures. Read the policy with the Windows registry
// API so an access failure cannot silently select the inactive user settings.
const winInetProxyValueNames = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL', 'AutoDetect'] as const;
type WinInetProxyValueName = typeof winInetProxyValueNames[number];
type WindowsScope = { scope: keyof typeof registryScopes; autoDetect: boolean; values?: Record<WinInetProxyValueName, string> };
const readWindowsScope = async (read: ReadSetting, includeProxyValues = false): Promise<WindowsScope | undefined> => {
  // Read the effective policy and the connection flags from its matching hive.
  // A missing blob is allowed (the root AutoDetect value is checked separately).
  const script = "$ErrorActionPreference = 'Stop'; " +
    "$scope = 'user'; " +
    "$key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'); " +
    "if ($null -ne $key) { try { $value = $key.GetValue('ProxySettingsPerUser'); " +
    "if ($value -eq 0 -and $null -ne $value) { $scope = 'machine' } elseif ($null -ne $value -and $value -ne 1) { throw 'Unknown proxy policy' } " +
    "} finally { $key.Dispose() } }; " +
    "$hive = if ($scope -eq 'machine') { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }; " +
    "$connection = $hive.OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections'); " +
    "$auto = 0; if ($null -ne $connection) { try { $blob = $connection.GetValue('DefaultConnectionSettings'); " +
    "if ($null -ne $blob) { if ($blob -isnot [byte[]] -or $blob.Length -lt 12) { throw 'Invalid proxy connection flags' }; " +
    "if (([BitConverter]::ToUInt32($blob, 8) -band 8) -ne 0) { $auto = 1 } } } finally { $connection.Dispose() } }; " +
    "'{0}:{1}' -f $scope, $auto" +
    (includeProxyValues ?
      // Read the active hive's relevant settings in this same invocation.
      "; $root = $hive.OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'); " +
      "if ($null -eq $root) { throw 'Missing proxy settings' }; " +
      "try { $values = @{}; foreach ($name in @(" + winInetProxyValueNames.map((name) => "'" + name + "'").join(',') + ")) { " +
      "$values[$name] = [string]$root.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }; " +
      "ConvertTo-Json -InputObject $values -Compress } finally { $root.Dispose() }" : "");
  const output = (await read('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]))?.trim();
  const [token, ...rest] = output?.split(/\r?\n/) ?? [];
  const match = token?.match(/^(user|machine):([01])$/);
  if (!match) return undefined;
  const result: WindowsScope = { scope: match[1] as keyof typeof registryScopes, autoDetect: match[2] === '1' };
  if (includeProxyValues) {
    try {
      const values = JSON.parse(rest.join('\n')) as Record<string, unknown> | null;
      if (!values || !winInetProxyValueNames.every((name) => typeof values[name] === 'string')) return undefined;
      result.values = values as Record<WinInetProxyValueName, string>;
    } catch {
      return undefined;
    }
  } else if (rest.length) {
    return undefined;
  }
  return result;
};
const registryValue = (output: string, name: string): string | undefined => {
  const pattern = new RegExp('^[ \\t]*' + name + '[ \\t]+REG_\\w+(?:[ \\t]+([^\\r\\n]*))?$', 'i');
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(pattern);
    if (match) {
      return (match[1] || '').trim();
    }
  }

  return undefined;
};

const normalizeProxyUrl = (proxy?: string | null): string | null =>
  proxy ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : 'http://' + proxy) : null;
// KIO stores a manual endpoint as a URL followed by a space and port.
const linuxEndpoint = (value?: string | null) => value ? normalizeProxyUrl(value.trim().replace(/ (\d+)$/, ':$1')) : null;
const normalizeBypass = (value?: string | null): string | null =>
  value?.split(/[,;\s]+/).filter(Boolean).join(',') || null;

type WindowsProxyProvider = 'wininet' | 'winhttp' | 'machine-environment' | 'user-environment';
type WindowsProxySnapshot = {
  provider?: WindowsProxyProvider;
  config?: SystemProxyConfig;
  winHttpFailed?: boolean;
  environmentFailed?: boolean;
};

const nativeProxyConfig = (server: string, bypass?: string): SystemProxyConfig => {
  let httpProxy: string | null = null;
  let httpsProxy: string | null = null;
  if (server.includes('=')) {
    for (const entry of server.split(';')) {
      const [protocol, proxy] = entry.split('=');
      if (!proxy) {
        continue;
      }
      if (protocol === 'http') {
        httpProxy = normalizeProxyUrl(proxy);
      }
      if (protocol === 'https') {
        httpsProxy = normalizeProxyUrl(proxy);
      }
    }
  } else {
    httpProxy = httpsProxy = normalizeProxyUrl(server);
  }

  return { http_proxy: httpProxy, https_proxy: httpsProxy,
    no_proxy: bypass === '(none)' ? null : normalizeBypass(bypass) };
};

const readWinHttpCommands = async (read: ReadSetting): Promise<string[]> => {
  // dump emits replayable command syntax, unlike localized show labels.
  // Interpret only a complete, recognized proxy command; never execute it.
  const dump = await read('netsh', ['winhttp', 'dump']);

  return dump?.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !/^(?:pushd winhttp|popd)$/i.test(line)) || [];
};

// The shared resolver collapses all four providers into windows-system.
// Select the endpoint and bypass grammar from the same read instead of
// re-reading another provider and comparing only its bypass text.
const readWindowsProxySnapshot = async (read: ReadSetting, registry?: string): Promise<WindowsProxySnapshot> => {
  if (registry) {
    const value = (name: string) => registryValue(registry, name);
    const enabled = /^(?:0x0*1|1)$/i.test(value('ProxyEnable') || '');
    const server = value('ProxyServer');
    const pac = value('AutoConfigURL');
    if (pac || (enabled && server)) {
      const config = enabled && server ? nativeProxyConfig(server, value('ProxyOverride'))
        : { http_proxy: null, https_proxy: null, no_proxy: null };

      return { provider: 'wininet', config: { ...config, pac_url: pac || null } };
    }
  }
  const commands = await readWinHttpCommands(read);
  const command = commands.at(-1);
  const direct = commands.length === 1 && /^reset proxy$/i.test(command || '');
  const proxy = command?.match(/^set proxy\s+(?:proxy-server\s*=\s*)?(?:"([^"]+)"|([^\s"]+))(?:\s+(?:bypass-list\s*=\s*)?(?:"([^"]*)"|([^\s"]+)))?$/i);
  if (proxy && commands.slice(0, -1).every((line) => /^reset proxy$/i.test(line))) {
    return { provider: 'winhttp', config: nativeProxyConfig(proxy[1] || proxy[2], proxy[3] ?? proxy[4]) };
  }
  // Unknown or failed reads cannot establish direct access. The router
  // will fail visibly rather than use an unrelated host-managed route.
  const winHttpFailed = !direct;
  const environmentProviders: Array<[WindowsProxyProvider, string]> = [
    ['machine-environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'],
    ['user-environment', 'HKCU\\Environment']
  ];
  let environmentFailed = false;
  for (const [provider, path] of environmentProviders) {
    const registry = await read('reg', ['query', path]);
    if (!registry?.trim()) {
      environmentFailed = true;
      continue;
    }
    const httpProxy = normalizeProxyUrl(registryValue(registry, 'HTTP_PROXY'));
    const httpsProxy = normalizeProxyUrl(registryValue(registry, 'HTTPS_PROXY'));
    if (httpProxy || httpsProxy) {
      return { provider, winHttpFailed, environmentFailed, config: { http_proxy: httpProxy, https_proxy: httpsProxy,
        no_proxy: normalizeBypass(registryValue(registry, 'NO_PROXY')) } };
    }
  }

  return { winHttpFailed, environmentFailed };
};

export const discoverWindowsProxy = async (read: ReadSetting = readWindowsProxySetting): Promise<SystemProxyConfig> => {
  // Capture the process overrides before the first await, just as the shared resolver does.
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const environment = {
    http_proxy: normalizeProxyUrl(http_proxy || HTTP_PROXY || all_proxy || ALL_PROXY),
    https_proxy: normalizeProxyUrl(https_proxy || HTTPS_PROXY || all_proxy || ALL_PROXY),
    no_proxy: normalizeBypass(no_proxy || NO_PROXY)
  };
  const scope = await readWindowsScope(read);
  if (!scope) {
    return { ...environment, source: 'environment', discoveryError: true, winInetVerified: false };
  }
  const location = registryScopes[scope.scope];
  const registry = await read('reg', ['query', location.path]);
  const confirmedScope = await readWindowsScope(read);
  if (!confirmedScope || scope.scope !== confirmedScope.scope || scope.autoDetect !== confirmedScope.autoDetect) {
    return { ...environment, source: 'environment', discoveryError: true, winInetVerified: false };
  }
  const validRegistry = registry && registry.split(/\r?\n/).some((line) => line.trim().toLowerCase() === location.header.toLowerCase());
  if (validRegistry && (scope.autoDetect || /^(?:0x0*1|1)$/i.test(registryValue(registry, 'AutoDetect') || ''))) {
    // Only the host can preserve WPAD precedence and the explicit PAC
    // fallback when both are enabled. Retain the configured PAC for display
    // and policy tracking, but do not evaluate it ahead of auto-detection.
    const pac = registryValue(registry, 'AutoConfigURL');
    return { source: 'windows-system', autoDetect: true, winInetVerified: true, pacProvider: 'wininet',
      ...(pac && { pac_url: pac }) };
  }
  const { provider, config, winHttpFailed, environmentFailed } = await readWindowsProxySnapshot(read, validRegistry ? registry : undefined);
  if (validRegistry && (provider !== 'wininet' || !config?.pac_url)) {
    // A direct WinHTTP result must still hold after reading the lower
    // priority environment keys. Never cache a mixed snapshot as direct.
    const recheck = provider !== 'wininet' && provider !== 'winhttp' && !winHttpFailed ? await readWinHttpCommands(read) : undefined;
    // A lower-priority read can take seconds. Invalidate this candidate
    // if either the active hive or its proxy policy changed during the wait.
    const finalScope = await readWindowsScope(read, true);
    const normalized = (name: WinInetProxyValueName, value?: string) => {
      const text = value?.trim() ?? '';
      return name === 'ProxyEnable' || name === 'AutoDetect'
        ? /^(?:0x0*1|1)$/i.test(text) : text;
    };
    if (finalScope?.scope !== scope.scope || finalScope.autoDetect !== scope.autoDetect ||
        !finalScope.values || winInetProxyValueNames.some((name) =>
          normalized(name, finalScope.values?.[name]) !== normalized(name, registryValue(registry, name)))) {
      return { ...environment, source: 'environment', discoveryError: true, winInetVerified: false };
    }
    if (recheck && (recheck.length !== 1 || !/^reset proxy$/i.test(recheck[0]))) {
      return { ...environment, source: 'environment', discoveryError: true, winHttpVerified: false, winInetVerified: true };
    }
    // Separate Windows providers do not expose a common atomic snapshot.
    // Recheck WinHTTP after the final registry read as well; absence is
    // intentionally not TTL-cached by the caller.
    if (recheck) {
      const latest = await readWinHttpCommands(read);
      if (latest.length !== 1 || !/^reset proxy$/i.test(latest[0])) {
        return { ...environment, source: 'environment', discoveryError: true, winHttpVerified: false, winInetVerified: true };
      }
    }
  }
  // WinHTTP failures affect display and cache freshness, but a valid
  // WinINet read still proves removal of its AutoConfigURL.
  const status = !validRegistry ? { discoveryError: true, winInetVerified: false }
    : winHttpFailed ? { discoveryError: true, winInetVerified: true, winHttpVerified: false }
      : environmentFailed ? { discoveryError: true, winInetVerified: true } : {};
  if (!config) {
    return { ...environment, ...status, source: 'environment', ...(!status.discoveryError && { confirmedNoProxy: true }) };
  }
  const native = provider === 'wininet' || provider === 'winhttp';

  return {
    http_proxy: environment.http_proxy || config.http_proxy,
    https_proxy: environment.https_proxy || config.https_proxy,
    no_proxy: environment.no_proxy || config.no_proxy,
    pac_url: config.pac_url || null,
    source: environment.http_proxy || environment.https_proxy ? 'windows-system + environment' : 'windows-system',
    ...status,
    windowsBypass: native && !environment.no_proxy && !config.pac_url ? provider : undefined,
    ...(config.pac_url && { pacProvider: 'wininet' as const })
  };
};

// Neither desktop exposes an atomic multi-key read here. Confirm the
// complete manual route, including its bypass list, before retiring a PAC.
const confirmManualSettings = async (read: () => Promise<Array<string | null | undefined>>): Promise<string[] | null> => {
  const initial = await read();
  if (!initial.every((value): value is string => typeof value === 'string')) {
    return null;
  }
  const confirmed = await read();

  return initial.every((value, index) => value === confirmed[index]) ? initial : null;
};

// GVariant prints strings using either quote style, with backslash escapes.
const decodeGVariantString = (raw: string | undefined): string | undefined => {
  const value = raw?.trim();
  if (!value || value.length < 2 || !["'", '"'].includes(value[0]) || value.at(-1) !== value[0]) {
    return undefined;
  }
  const quote = value[0];
  const escapes: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"' };
  let decoded = '';
  for (let index = 1; index < value.length - 1; index++) {
    const char = value[index];
    if (char === quote) {
      return undefined;
    }
    if (char !== '\\') {
      decoded += char;
      continue;
    }
    const escape = value[++index];
    if (escape === 'u' || escape === 'U') {
      const width = escape === 'u' ? 4 : 8;
      const digits = value.slice(index + 1, index + 1 + width);
      if (digits.length !== width || !/^[0-9a-f]+$/i.test(digits)) {
        return undefined;
      }
      const code = Number.parseInt(digits, 16);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return undefined;
      }
      decoded += String.fromCodePoint(code);
      index += width;
    } else if (index < value.length - 1 && Object.prototype.hasOwnProperty.call(escapes, escape)) {
      decoded += escapes[escape];
    } else {
      return undefined;
    }
  }

  return decoded;
};

// A missing schema allows KDE to participate. A failed read cannot
// establish the absence of a higher-priority proxy.
const readGnomeSettings = async (
  read: ReadSetting, linuxDetected: boolean, allowPac: boolean
): Promise<(SystemProxyConfig & { inactive?: boolean }) | null> => {
  const schema = 'org.gnome.system.proxy';
  const get = (key: string, group = schema) => read('gsettings', ['get', group, key]);
  const rawMode = await get('mode');
  if (rawMode === null) {
    return {};
  }
  const mode = rawMode?.trim();
  if (mode === undefined) {
    const schemas = await read('gsettings', ['list-schemas']);

    return schemas === null || (typeof schemas === 'string' && !schemas.split(/\r?\n/).includes(schema)) ? {} : null;
  }
  if (mode === "'none'") {
    return { inactive: true };
  }
  if (mode === "'auto'") {
    const url = (await get('autoconfig-url'))?.trim();
    const decoded = decodeGVariantString(url);
    if (decoded === undefined || (await get('mode'))?.trim() !== mode ||
        decodeGVariantString(await get('autoconfig-url') ?? undefined) !== decoded) {
      return null;
    }
    // URL paths may end with non-ASCII whitespace such as U+FEFF.
    const pac_url = decoded;
    if (/^[\t\n\r ]*$/.test(pac_url)) {
      // GNOME automatic mode without an explicit URL asks the host for WPAD.
      return { source: 'linux-system', autoDetect: true, pacProvider: 'linux' };
    }

    return allowPac ? { source: 'linux-system', pac_url, pacProvider: 'linux' } : null;
  }
  if (mode !== "'manual'") {
    return null;
  }
  // Read the replacement itself. An earlier linux-system result may be from KDE.
  const confirmed = await confirmManualSettings(() => Promise.all([
    get('host', schema + '.http'), get('port', schema + '.http'),
    get('host', schema + '.https'), get('port', schema + '.https'), get('ignore-hosts')
  ]));
  if (!confirmed || (await get('mode'))?.trim() !== mode) {
    return null;
  }
  const [httpHost, httpPort, httpsHost, httpsPort, bypass] = confirmed;
  const endpoint = (host: string, port: string) => {
    const name = host.trim().replace(/^'|'$/g, '');

    return name && port.trim() ? normalizeProxyUrl((isIPv6(name) ? '[' + name + ']' : name) + ':' + port.trim()) : null;
  };
  const http_proxy = endpoint(httpHost, httpPort);
  const https_proxy = endpoint(httpsHost, httpsPort);

  // Strip only the outer GSettings array. IPv6 entries use brackets to
  // distinguish a port suffix from the last part of the address.
  const entries = bypass.trim().replace(/^@as\s+/, '').replace(/^\[|\]$/g, '').replace(/'/g, '');

  // The shared Linux resolver accepts an empty manual GNOME snapshot.
  // An environment-only fallback did not confirm the desktop provider.
  return http_proxy || https_proxy || linuxDetected
    ? { http_proxy, https_proxy, no_proxy: normalizeBypass(entries), source: 'linux-system' }
    : { inactive: true };
};

// KIO stores the proxy group in kioslaverc. The shared resolver checks
// global settings, which are still a fallback when KIO has no ProxyType.
// Keep every key in a snapshot tied to the same configuration file.
const readKdeSettings = async (read: ReadSetting) => {
  let command = 'kreadconfig5';
  const get = (file: string[], key: string, fallback = '') =>
    read(command, [...file, '--default', fallback, '--group', 'Proxy Settings', '--key', key]);
  const file = ['--file', 'kioslaverc'];
  let native = await get(file, 'ProxyType');
  if (native === null) {
    command = 'kreadconfig6';
    native = await get(file, 'ProxyType');
  }
  const global = native?.trim() === '';
  const mode = global ? await get([], 'ProxyType', '0') : native;

  return {
    command, global,
    mode: mode === null ? 'absent' : mode?.trim(),
    get: (key: string) => get(global ? [] : file, key)
  };
};

const systemdEscapes: Record<string, string> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', '"': '"', "'": "'", s: ' ', ' ': ' '
};

// Decode numeric escapes only after recognizing item boundaries. Hex and
// octal escapes encode bytes, so adjacent escapes may form one UTF-8 character.
const decodeSystemdItem = (raw: string): string | null | undefined => {
  if (!raw.includes('\\')) {
    return raw;
  }
  const bytes = Buffer.from(raw);
  let written = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 92) {
      bytes[written++] = bytes[i];
      continue;
    }
    const marker = String.fromCharCode(bytes[++i]);
    const literal = systemdEscapes[marker];
    if (literal !== undefined) {
      bytes[written++] = literal.charCodeAt(0);
      continue;
    }
    const octal = /[0-7]/.test(marker);
    const width = octal ? 3 : marker === 'x' ? 2 : marker === 'u' ? 4 : marker === 'U' ? 8 : 0;
    const start = octal ? i : i + 1;
    const digits = bytes.toString('latin1', start, start + width);
    if (!width || digits.length !== width || !(octal ? /^[0-7]+$/ : /^[0-9a-f]+$/i).test(digits)) {
      return undefined;
    }
    const code = parseInt(digits, octal ? 8 : 16);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || (octal && code > 255)) {
      return undefined;
    }
    if (octal || marker === 'x') {
      bytes[written++] = code;
    } else {
      written += bytes.write(String.fromCodePoint(code), written);
    }
    i = start + width - 1;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, written));
  } catch {
    // A syntactically valid but non-UTF-8 assignment is skipped individually.
    return null;
  }
};

// Split whole systemd assignments before looking at names. Text such as
// HTTP_PROXY=... inside a quoted description is part of that value.
const systemdAssignments = (input: string): string[] => {
  const items: string[] = [];
  let token = '';
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '\\') {
      if (++i === input.length) {
        return [];
      }
      token += char + input[i];
    } else if (quote) {
      if (char === quote) {
        quote = '';
      } else {
        token += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (token) {
        items.push(token);
        token = '';
      }
    } else {
      token += char;
    }
  }
  if (quote) {
    return [];
  }
  if (token) {
    items.push(token);
  }

  const decoded = items.map(decodeSystemdItem);

  return decoded.includes(undefined) ? [] : decoded.filter((item): item is string => item !== null);
};

// Match the pinned resolver's environment-file and systemd precedence.
type LinuxProxyFile = { content: string; kind: 'environment' | 'systemd' | 'auto' };
const parseLinuxProxyFiles = (files: LinuxProxyFile[]): SystemProxyConfig | null => {
  const variables: Record<string, string> = {};
  const assign = (key: string, value: string) => {
    const name = key.toLowerCase();
    if (['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)) {
      variables[name] = value.trim().replace(/^["']|["']$/g, '');
    }
  };
  for (const { content, kind } of files) {
    let section = '';
    const continued: string[] = [];
    // Each file owns its section and continuation state. Only assignments
    // are shared across systemd drop-ins, in lexical order.
    for (const physical of (content + '\n').split(/\r?\n/)) {
      if (/^\s*[#;]/.test(physical)) {
        continue;
      }
      if (physical.endsWith('\\')) {
        continued.push(physical.slice(0, -1), ' ');
        continue;
      }
      const line = continued.length ? continued.join('') + physical : physical;
      continued.length = 0;
      const heading = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (heading && kind !== 'environment') {
        section = heading[1];
        continue;
      }
      const directive = kind !== 'environment' && (section === 'Manager' || (kind === 'auto' && !section))
        ? line.trim().match(kind === 'systemd' ? /^DefaultEnvironment\s*=\s*(.*)$/ : /^(?:Default)?Environment\s*=\s*(.*)$/i)
        : null;
      if (directive) {
        if (!directive[1]) {
          for (const key of Object.keys(variables)) {
            delete variables[key];
          }
        }
        for (const item of systemdAssignments(directive[1])) {
          const separator = item.indexOf('=');
          if (separator > 0) {
            assign(item.slice(0, separator), item.slice(separator + 1));
          }
        }
      } else if (kind === 'environment' || (kind === 'auto' && !section)) {
        const match = line.trim().match(/^(?:export\s+)?([A-Z_]+)\s*=\s*(.*)$/i);
        if (match) {
          assign(match[1], match[2]);
        }
      }
    }
  }
  const http_proxy = linuxEndpoint(variables.http_proxy || variables.all_proxy);
  const https_proxy = linuxEndpoint(variables.https_proxy || variables.all_proxy);

  return http_proxy || https_proxy ? { source: 'linux-system', http_proxy, https_proxy,
    no_proxy: normalizeBypass(variables.no_proxy) } : null;
};

// Retain the standalone parser for callers exercising either syntax.
export const parseLinuxFallback = (content: string): SystemProxyConfig | null =>
  parseLinuxProxyFiles([{ content, kind: 'auto' }]);

// Opening a FIFO can block before an AbortSignal reaches readFile. Verify
// and read the same non-blocking descriptor, keeping the reservation until
// the underlying work settles even if the shared lookup has timed out.
export const readLinuxFallback = (root = '/etc'): Promise<SystemProxyConfig | null> =>
  waitForRequestRead((signal) => withLocalReadSlot(async () => {
    let remaining = 1024 * 1024;
    const readOptional = async (path: string) => {
      signal.throwIfAborted();
      try {
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile()) {
            return '';
          }
          if (stat.size > remaining) {
            throw new Error('Linux proxy configuration exceeds the read limit');
          }
          // Limit growth between stat and read, including zero-size virtual files.
          const buffer = Buffer.allocUnsafe(stat.size + 1);
          let size = 0;
          while (size < buffer.length) {
            signal.throwIfAborted();
            const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
            if (!bytesRead) {
              break;
            }
            size += bytesRead;
          }
          if (size !== stat.size) {
            throw new Error('Linux proxy configuration changed during discovery');
          }
          remaining -= size;

          return buffer.toString('utf8', 0, size);
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        return '';
      }
    };
    const environment = parseLinuxProxyFiles([{ content: await readOptional(join(root, 'environment')), kind: 'environment' }]);
    if (environment) {
      return environment;
    }
    signal.throwIfAborted();
    const directory = join(root, 'systemd/system.conf.d');
    let files: string[];
    try {
      files = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return null;
    }
    const content: LinuxProxyFile[] = [];
    for (const file of files.filter((name) => name.endsWith('.conf')).sort()) {
      content.push({ content: await readOptional(join(directory, file)), kind: 'systemd' });
    }

    return parseLinuxProxyFiles(content);
  }), undefined, createRequestDeadline(5000));

const linuxEnvironment = () => {
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const endpoint = (...values: Array<string | undefined>) => normalizeProxyUrl(values.map((value) => value?.trim()).find(Boolean));

  return {
    http: endpoint(http_proxy, HTTP_PROXY, all_proxy, ALL_PROXY),
    https: endpoint(https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY),
    bypass: normalizeBypass(no_proxy) || normalizeBypass(NO_PROXY)
  };
};

type LinuxConfirmation = {
  candidate: SystemProxyConfig;
  rediscover: () => Promise<SystemProxyConfig>;
};

const readLinuxSettings = async (
  read: ReadSetting, readFallback: () => Promise<SystemProxyConfig | null>, confirmation?: LinuxConfirmation
): Promise<SystemProxyConfig | null> => {
  const before = await readGnomeSettings(read, !confirmation || !!confirmation.candidate.source?.startsWith('linux-system'), !confirmation);
  if (!before || before.source) {
    return before;
  }
  const monitor = before.inactive ? read.monitorGnome?.() : undefined;
  try {
    const current = await readLowerPrioritySettings(read, readFallback, confirmation);

    return monitor?.changed() ? null : current;
  } finally {
    monitor?.close();
  }
};

const readLowerPrioritySettings = async (
  read: ReadSetting, readFallback: () => Promise<SystemProxyConfig | null>, confirmation?: LinuxConfirmation
): Promise<SystemProxyConfig | null> => {
  const kde = await readKdeSettings(read);
  if (!kde.mode || !['absent', '0', '1', '2', '3', '4'].includes(kde.mode)) {
    return null;
  }
  const pac = kde.mode === '2' ? (await kde.get('Proxy Config Script'))?.trim() : '';
  if (pac === undefined || (pac && confirmation)) {
    return null;
  }
  const readManual = () => Promise.all(['httpProxy', 'httpsProxy', 'NoProxyFor', 'ReversedException'].map(kde.get));
  const manual = kde.mode === '1' ? await readManual() : undefined;
  const kdeUnchanged = async (): Promise<boolean> => {
    if (manual) {
      const confirmed = await readManual();
      if (!manual.every((value, index) => typeof value === 'string' && value === confirmed[index])) {
        return false;
      }
    }

    const confirmed = await readKdeSettings(read);

    return confirmed.command === kde.command && confirmed.mode === kde.mode && confirmed.global === kde.global &&
      (kde.mode !== '2' || (await confirmed.get('Proxy Config Script'))?.trim() === pac);
  };
  const override = linuxEnvironment();
  const replacement: SystemProxyConfig = pac ? { source: 'linux-system', pac_url: pac, pacProvider: 'linux' }
    : kde.mode === '3' ? { source: 'linux-system', autoDetect: true, pacProvider: 'linux' }
    : manual ? { source: 'linux-system' }
    : confirmation ? await confirmation.rediscover() : await readFallback() || { source: 'environment' };
  if (replacement.pac_url && !pac) {
    return replacement;
  }
  const checkGnome = () => readGnomeSettings(read, !confirmation || !!replacement.source?.startsWith('linux-system'), !confirmation);
  const after = await checkGnome();
  if (!after || after.source) {
    return after;
  }
  if (confirmation && !manual && !replacement.autoDetect && replacement.source?.startsWith('linux-system')) {
    // A nonmanual desktop cannot authenticate a desktop endpoint. Accept
    // only a matching independently read environment-file/systemd route.
    const fallback = await readFallback();
    if (!fallback || linuxEndpoint(replacement.http_proxy) !== (override.http || fallback.http_proxy) ||
        linuxEndpoint(replacement.https_proxy) !== (override.https || fallback.https_proxy) ||
        normalizeBypass(replacement.no_proxy) !== (override.bypass || fallback.no_proxy)) {
      return null;
    }
  }

  if (!await kdeUnchanged()) {
    return null;
  }
  const finalGnome = await checkGnome();
  if (!finalGnome || finalGnome.source) {
    return finalGnome;
  }
  if (!await kdeUnchanged()) {
    return null;
  }
  if (!manual) {
    // Cache only a fully verified cold no-proxy lookup. An unverified
    // fallback, automatic mode or previous PAC replacement is not absence.
    if (!confirmation && kde.mode === '0' && after.inactive && finalGnome.inactive &&
        replacement.source === 'environment' && !replacement.http_proxy && !replacement.https_proxy &&
        !replacement.pac_url && !replacement.autoDetect && !override.http && !override.https) {
      return { ...replacement, confirmedNoProxy: true };
    }

    return replacement;
  }
  const [http, https, bypass, reversed] = manual;
  const flag = reversed?.trim().toLowerCase();
  if (flag === undefined || !['', '0', 'false', 'no', 'off', '1', 'true', 'yes', 'on'].includes(flag)) {
    return null;
  }

  return {
    source: 'linux-system',
    http_proxy: linuxEndpoint(http),
    https_proxy: linuxEndpoint(https),
    no_proxy: normalizeBypass(bypass),
    kdeBypass: ['1', 'true', 'yes', 'on'].includes(flag) ? 'only' : 'exclude'
  };
};

export const confirmSystemProxyReplacement = async (
  provider: PacProvider, candidate: SystemProxyConfig, rediscover: () => Promise<SystemProxyConfig>,
  read: ReadSetting = readNativeSetting,
  readFallback: () => Promise<SystemProxyConfig | null> = readLinuxFallback
): Promise<SystemProxyConfig | null> => {
  if (provider === 'wininet') {
    // A successful discovery already checked AutoConfigURL in the same
    // registry read as the route. Retry a failed read once, using its route.
    const unverified = (config: SystemProxyConfig) => config.discoveryError && !config.winInetVerified;
    const current = unverified(candidate) ? await rediscover() : candidate;

    return unverified(current) ? null : current;
  }
  if (provider !== 'linux') {
    return provider === 'macos' && candidate.source?.startsWith('macos-system') ? candidate : null;
  }
  return readLinuxSettings(read, readFallback, { candidate, rediscover });
};

export const discoverSystemProxy = (
  resolve = getSystemProxy, platform = process.platform, read: ReadSetting = readNativeSetting,
  readFallback: () => Promise<SystemProxyConfig | null> = readLinuxFallback
): Promise<SystemProxyConfig> => {
  if (platform === 'linux') {
    // The shared Linux lookup drops ReversedException and opens systemd
    // entries without O_NONBLOCK. Use the same native readers on cold
    // start, cache refresh and verification of a removed PAC.
    const { http, https, bypass } = linuxEnvironment();

    return readLinuxSettings(read, readFallback).then((current) => {
      if (!current) {
        throw new Error('System proxy discovery failed; retry to refresh desktop settings');
      }

      return {
        ...current,
        source: current.source === 'environment' || !(http || https) ? current.source : 'linux-system + environment',
        http_proxy: http || current.http_proxy,
        https_proxy: https || current.https_proxy,
        no_proxy: bypass || current.no_proxy,
        kdeBypass: bypass ? undefined : current.kdeBypass
      };
    });
  }

  const saved = new Map<string, string>();
  try {
    for (const key of Object.keys(process.env)) {
      const name = key.toLowerCase();
      if (!['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)) {
        continue;
      }
      const value = process.env[key];
      if (value === undefined) {
        continue;
      }
      const normalized = name === 'no_proxy' ? value.split(/[,;\s]+/).filter(Boolean).join(',') : value.trim();
      if (normalized !== value) {
        saved.set(key, value);
        process.env[key] = normalized;
      }
    }
    // @usebruno/requests 0.23.0 captures its environment before the first await.
    // Restore synchronously: never hold altered environment across OS discovery.
    if (platform === 'win32') {
      return discoverWindowsProxy();
    }

    return resolve().then((system) => {
      if (system.pac_url) {
        const pacProvider: PacProvider = platform === 'darwin' && system.source?.startsWith('macos-system') ? 'macos' : 'unknown';

        return { ...system, pacProvider };
      }

      // The pinned macOS resolver reports macos-system even for an empty
      // successful scutil result. Only its failure path returns environment.
      return platform === 'darwin' && system.source === 'environment' ? { ...system, discoveryError: true } : system;
    });
  } finally {
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  }
};
