import { describe, expect, it, vi } from 'vitest';
import childProcess from 'child_process';
import { join, win32 } from 'path';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { matchesSystemBypass } from './system-proxy-bypass';
import { confirmSystemProxyReplacement, discoverWindowsProxy as discoverNativeWindowsProxy, discoverSystemProxy, parseLinuxFallback, readLinuxFallback } from './system-proxy-discovery';

// Existing provider tests assume the default per-user policy. Keep their
// registry/netsh mocks focused on discovery, and exercise policy separately.
const proxyValues = (registry?: string | null) => Object.fromEntries(
  ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL', 'AutoDetect'].map((name) => [
    name, registry?.match(new RegExp('^[ \\t]*' + name + '[ \\t]+REG_\\w+(?:[ \\t]+([^\\r\\n]*))?$', 'im'))?.[1]?.trim() ?? ''
  ])
);
const discoverWindowsProxy = (read: NonNullable<Parameters<typeof discoverNativeWindowsProxy>[0]>) =>
  discoverNativeWindowsProxy(async (command, args) => {
    if (command !== 'powershell.exe') return read(command, args);
    if (!args.at(-1)?.includes('ConvertTo-Json')) return 'user:0';
    const registry = await read('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    if (!registry) return undefined;
    return 'user:0\n' + JSON.stringify(proxyValues(registry));
  });

describe('system proxy discovery environment boundary', () => {
  it('keeps macOS fallback endpoints while distinguishing a failed scutil lookup from no PAC', async () => {
    const environment = { source: 'environment', http_proxy: 'http://env.test:8080' };
    await expect(discoverSystemProxy(async () => environment, 'darwin')).resolves.toEqual({ ...environment, discoveryError: true });
    const direct = { source: 'macos-system', pac_url: null };
    await expect(discoverSystemProxy(async () => direct, 'darwin')).resolves.toEqual(direct);
  });

  it('normalizes blank overrides only during the synchronous shared capture', async () => {
    vi.stubEnv('http_proxy', '  ');
    vi.stubEnv('no_proxy', ', ; ');
    try {
      const result = discoverSystemProxy(async () => {
        expect(process.env.http_proxy).toBe('');
        expect(process.env.no_proxy).toBe('');

        return { http_proxy: 'http://os-proxy.test:8080' };
      }, 'darwin');
      expect(process.env.http_proxy).toBe('  ');
      expect(process.env.no_proxy).toBe(', ; ');
      await expect(result).resolves.toEqual({ http_proxy: 'http://os-proxy.test:8080' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const header = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n';

const clearProxyEnvironment = () => {
  for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    vi.stubEnv(name, '');
    if (process.platform !== 'win32') {
      vi.stubEnv(name.toUpperCase(), '');
    }
  }
};

describe('Windows effective policy scope', () => {
  const machineHeader = header.replace('HKEY_CURRENT_USER', 'HKEY_LOCAL_MACHINE');

  it('uses only absolute Windows system tools and skips discovery without a trusted root', async () => {
    const root = win32.join('D:\\', 'Operating System');
    const commands: string[] = [];
    const run = vi.spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], _options: unknown,
      done: (error: null, value: string) => void) => {
      commands.push(file);
      const name = win32.basename(file);
      done(null, name === 'powershell.exe'
        ? 'user:0' + (args.at(-1)?.includes('ConvertTo-Json') ? '\n' + JSON.stringify(proxyValues(header)) : '')
        : name === 'netsh.exe' ? 'reset proxy' : header);
    }) as typeof childProcess.execFile);
    try {
      vi.stubEnv('SystemRoot', undefined);
      await expect(discoverNativeWindowsProxy()).resolves.toMatchObject({ discoveryError: true });
      expect(run).not.toHaveBeenCalled();
      vi.stubEnv('SystemRoot', root);
      await expect(discoverNativeWindowsProxy()).resolves.toMatchObject({ confirmedNoProxy: true });
      const system = win32.join(root, 'System32');
      expect(new Set(commands)).toEqual(new Set([
        win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        win32.join(system, 'reg.exe'), win32.join(system, 'netsh.exe')
      ]));
    } finally {
      run.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('uses machine settings and never queries an inactive user registry', async () => {
    clearProxyEnvironment();
    try {
      const read = vi.fn(async (command: string, args: string[]) => {
        const machine = machineHeader + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    machine.test:3128';
        if (command === 'powershell.exe') {
          return 'machine:0' + (args.at(-1)?.includes('ConvertTo-Json') ? '\n' + JSON.stringify(proxyValues(machine)) : '');
        }
        if (args[1].startsWith('HKLM')) {
          return machine;
        }
        return header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    obsolete.test:8080';
      });
      await expect(discoverNativeWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://machine.test:3128', windowsBypass: 'wininet'
      });
      expect(read.mock.calls.filter(([command]) => command === 'reg')).toEqual([
        ['reg', ['query', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']]
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not confirm PAC removal if machine scope cannot be read or changes', async () => {
    const unknown = vi.fn(async () => undefined);
    await expect(discoverNativeWindowsProxy(unknown)).resolves.toMatchObject({ discoveryError: true, winInetVerified: false });
    expect(unknown).toHaveBeenCalledOnce();
    const changed = vi.fn().mockResolvedValueOnce('machine:0').mockResolvedValueOnce(machineHeader).mockResolvedValueOnce('user:0');
    await expect(discoverNativeWindowsProxy(changed)).resolves.toMatchObject({ discoveryError: true, winInetVerified: false });
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('does not accept a user registry header for machine scope', async () => {
    const read = async (command: string) => command === 'powershell.exe' ? 'machine:0' :
      command === 'netsh' ? 'reset proxy' : header;
    await expect(discoverNativeWindowsProxy(read)).resolves.toMatchObject({ discoveryError: true, winInetVerified: false });
  });
});

describe('Windows bypass provenance', () => {
  it('selects active WinINet overrides from the same read as the endpoint', async () => {
    clearProxyEnvironment();
    try {
      const native = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    proxy:8080\n    ProxyOverride    REG_SZ    printer*;10.*';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*,10.*', windowsBypass: 'wininet'
      });
      expect(read).toHaveBeenCalledTimes(2);

      vi.stubEnv('no_proxy', 'other*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({ no_proxy: 'other*', windowsBypass: undefined });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('distinguishes a failed WinHTTP lookup from confirmed direct access after inactive WinINet', async () => {
    clearProxyEnvironment();
    try {
      const discover = (winHttp?: string) => discoverWindowsProxy(async (command) => command === 'reg' ? header : winHttp);
      const failed = await discover();
      expect(failed).toMatchObject({ source: 'environment', discoveryError: true });
      await expect(confirmSystemProxyReplacement('wininet', failed, vi.fn())).resolves.toBe(failed);
      expect(await discover('reset proxy')).not.toHaveProperty('discoveryError');
      const fallback = await discoverWindowsProxy(async (command, args) =>
        command === 'netsh' ? undefined : args[1].startsWith('HKLM') ? '    HTTP_PROXY    REG_SZ    proxy:8080' : header);
      expect(fallback).toMatchObject({ http_proxy: 'http://proxy:8080', discoveryError: true, winHttpVerified: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['', 'Aktuelle WinHTTP-Proxyeinstellungen:\r\n    Proxyserver : proxy.test:3128\r\n', '현재 WinHTTP 프록시 설정:\r\n    직접 액세스'])
    ('reports an unrecognized WinHTTP result without guessing a route (%s)', async (output) => {
      clearProxyEnvironment();
      try {
        vi.stubEnv('https_proxy', 'env.test:8443');
        const result = await discoverWindowsProxy(async (command) => command === 'reg' ? header : output);
        expect(result).toMatchObject({
          source: 'environment', discoveryError: true, http_proxy: null, https_proxy: 'http://env.test:8443'
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

  it('recognizes active WinHTTP bypass and does not reinterpret registry NO_PROXY', async () => {
    clearProxyEnvironment();
    try {
      const direct = header + '    ProxyEnable    REG_DWORD    0x0';
      const read = vi.fn(async (command: string) => command === 'reg' ? direct :
        'set proxy proxy-server="proxy:8080" bypass-list="printer*"');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: 'winhttp'
      });
      await expect(discoverWindowsProxy(async () => undefined)).resolves.toMatchObject({ source: 'environment', discoveryError: true, winInetVerified: false });
      const fallback = vi.fn(async (command: string, args: string[]) =>
        command === 'netsh' ? 'reset proxy' :
        args[1].startsWith('HKLM') ? '    HTTP_PROXY    REG_SZ    proxy:8080\n    NO_PROXY    REG_SZ    printer*' : direct);
      await expect(discoverWindowsProxy(fallback)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: undefined
      });
      expect(fallback.mock.calls.filter(([command]) => command === 'netsh')).toHaveLength(3);
      const registryLocal = await discoverWindowsProxy(async (command, args) =>
        command === 'netsh' ? 'reset proxy' :
          args[1].startsWith('HKLM') ? '    HTTP_PROXY    REG_SZ    proxy:8080\n    NO_PROXY    REG_SZ    <local>,allowed.test' : direct);
      expect(matchesSystemBypass(new URL('http://printer/'), registryLocal.no_proxy, registryLocal.windowsBypass)).toBe(false);
      expect(matchesSystemBypass(new URL('http://allowed.test/'), registryLocal.no_proxy, registryLocal.windowsBypass)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a failed native lookup unverified after selecting a registry environment provider', async () => {
    clearProxyEnvironment();
    try {
      const read = vi.fn<(command: string, args: string[]) => Promise<string | undefined>>()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('reset proxy')
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('    HTTPS_PROXY    REG_SZ    secure:8443\n    NO_PROXY    REG_SZ    printer*')
        .mockResolvedValue('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    secure:8443\n    ProxyOverride    REG_SZ    printer*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        https_proxy: 'http://secure:8443', no_proxy: 'printer*', windowsBypass: undefined,
        winInetVerified: false, discoveryError: true
      });
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves PAC precedence and protocol-specific manual endpoints', async () => {
    clearProxyEnvironment();
    try {
      const native = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    http=plain:8080;https=secure:8443\n    ProxyOverride    REG_SZ    printer*\n    AutoConfigURL    REG_SZ    http://pac.test/script';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8443',
        pac_url: 'http://pac.test/script', pacProvider: 'wininet', windowsBypass: undefined
      });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('confirmed PAC removal', () => {
  const candidate = { source: 'environment' };

  it('confirms the transition from explicit PAC to verified WPAD', async () => {
    const registry = header + '    AutoDetect    REG_DWORD    0x1';
    const read = vi.fn(async (command: string) => command === 'reg' ? registry : 'reset proxy');
    const discover = () => discoverWindowsProxy(read);
    const automatic = await discover();
    expect(automatic).toMatchObject({ autoDetect: true, winInetVerified: true });
    await expect(confirmSystemProxyReplacement('wininet', automatic, discover)).resolves.toBe(automatic);
    const explicit = await discoverWindowsProxy(async () => registry + '\n    AutoConfigURL    REG_SZ    https://pac.test/proxy.pac');
    expect(explicit).toMatchObject({ pac_url: 'https://pac.test/proxy.pac', pacProvider: 'wininet',
      autoDetect: true, winInetVerified: true });
  });

  it('recognizes effective connection auto-detect when the root value is missing', async () => {
    const native = header + '    AutoConfigURL    REG_SZ    https://pac.test/proxy.pac';
    const read = vi.fn(async (command: string) => command === 'powershell.exe' ? 'user:1' : native);
    await expect(discoverNativeWindowsProxy(read)).resolves.toMatchObject({
      autoDetect: true, winInetVerified: true, pac_url: 'https://pac.test/proxy.pac'
    });
  });

  it('accepts locale-independent WinHTTP dump syntax and caches verified absence', async () => {
    clearProxyEnvironment();
    try {
      const discover = (output: string) => discoverWindowsProxy(async (command) => command === 'reg' ? header : output);
      await expect(discover('# Konfiguration\r\npushd winhttp\r\nset proxy proxy-server="proxy.test:3128" bypass-list="<local>;printer*"\r\npopd'))
        .resolves.toMatchObject({ http_proxy: 'http://proxy.test:3128', no_proxy: '<local>,printer*', windowsBypass: 'winhttp' });
      await expect(discover('# 설정\r\npushd winhttp\r\nreset proxy\r\npopd'))
        .resolves.toMatchObject({ confirmedNoProxy: true, source: 'environment' });
      await expect(discover('unknown')).resolves.toMatchObject({ winHttpVerified: false, discoveryError: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['HKLM', 'HKCU'])('does not cache absence after a failed %s environment read', async (hive) => {
    const read = async (command: string, args: string[]) => {
      if (command === 'netsh') {
        return 'reset proxy';
      }

      return args[1].startsWith(hive) && args[1].endsWith('Environment') ? undefined : header;
    };
    const result = await discoverWindowsProxy(read);
    expect(result).toMatchObject({ discoveryError: true, winInetVerified: true });
    expect(result).not.toHaveProperty('confirmedNoProxy');
  });

  it.each([true, false])('rejects a changed WinHTTP route after environment reads (configured=%s)', async (configured) => {
    clearProxyEnvironment();
    try {
      let dumps = 0;
      const result = await discoverWindowsProxy(async (command, args) => {
        if (command === 'netsh') {
          return ++dumps === 1 ? 'reset proxy' : 'set proxy proxy-server="new.test:8080"';
        }
  
        return configured && args[1].endsWith('Environment') ? '    HTTP_PROXY    REG_SZ    stale.test:8888' : header;
      });
      expect(result).toMatchObject({ discoveryError: true, winHttpVerified: false, winInetVerified: true });
      expect(result).not.toHaveProperty('confirmedNoProxy');
      expect(result.http_proxy).not.toBe('http://stale.test:8888');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['unchanged', 'restored-pac', 'changed-scope', 'unreadable-values'])(
    'validates effective scope and settings in the final native read (%s)', async (mode) => {
      clearProxyEnvironment();
      try {
        const read = vi.fn(async (command: string, args: string[]) => {
          if (command === 'powershell.exe') {
            if (!args.at(-1)?.includes('ConvertTo-Json')) return 'user:0';
            const values = proxyValues(header);
            if (mode === 'restored-pac') values.AutoConfigURL = 'https://proxy.test/script';
            if (mode === 'unreadable-values') return 'user:0';
            return (mode === 'changed-scope' ? 'machine:0' : 'user:0') + '\n' + JSON.stringify(values);
          }
          return command === 'netsh' ? 'set proxy proxy-server="fallback.test:8080"' : header;
        });
        const result = await discoverNativeWindowsProxy(read);
        if (mode === 'unchanged') {
          expect(result).toMatchObject({ http_proxy: 'http://fallback.test:8080', windowsBypass: 'winhttp' });
        } else {
          expect(result).toMatchObject({ winInetVerified: false, discoveryError: true });
        }
        expect(read.mock.calls.filter(([command]) => command === 'reg')).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

  it('rejects a manual WinINet candidate when PAC is restored during final verification', async () => {
    let reads = 0;
    const manual = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    manual.test:8080';
    const read = async (command: string) => {
      if (command !== 'reg') {
        throw new Error('Unexpected fallback');
      }
      return ++reads === 1 ? manual : manual + '\n    AutoConfigURL    REG_SZ    https://pac.test/script';
    };
    await expect(discoverWindowsProxy(read)).resolves.toMatchObject({ discoveryError: true, winInetVerified: false });
  });

  it('does not confirm WinHTTP absence when the route changes during the final WinINet query', async () => {
    let finalRead = false;
    const read = async (command: string, args: string[]) => {
      if (command === 'powershell.exe') {
        if (args.at(-1)?.includes('ConvertTo-Json')) {
          finalRead = true;
          return 'user:0\n' + JSON.stringify(proxyValues(header));
        }
        return 'user:0';
      }
      return command === 'netsh' && finalRead ? 'set proxy proxy-server="new.test:8080"' :
        command === 'netsh' ? 'reset proxy' : header;
    };
    await expect(discoverNativeWindowsProxy(read)).resolves.toMatchObject({ discoveryError: true, winHttpVerified: false });
  });

  it('rejects WinHTTP if the WinINet PAC reappears during the fallback lookup', async () => {
    let restored = false;
    const read = async (command: string) => {
      if (command === 'netsh') {
        restored = true;

        return 'set proxy proxy-server="fallback.test:8080"';
      }

      return restored ? header + '    AutoConfigURL    REG_SZ    https://proxy.test/script' : header;
    };
    const provisional = await discoverWindowsProxy(read);
    expect(provisional).toMatchObject({ winInetVerified: false, discoveryError: true });
    await expect(confirmSystemProxyReplacement('wininet', provisional, () => discoverWindowsProxy(read)))
      .resolves.toMatchObject({ pac_url: 'https://proxy.test/script', pacProvider: 'wininet' });
  });

  it('uses the recovered WinINet route instead of caching the provisional WinHTTP fallback', async () => {
    const registry = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    recovered.test:8080';
    const read = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('set proxy proxy-server="fallback.test:8080"')
      .mockResolvedValue(registry);
    clearProxyEnvironment();
    try {
      const provisional = await discoverWindowsProxy(read);
      expect(provisional).toMatchObject({ http_proxy: 'http://fallback.test:8080', discoveryError: true });
      const current = await confirmSystemProxyReplacement('wininet', provisional, () => discoverWindowsProxy(read));
      expect(current).toMatchObject({ http_proxy: 'http://recovered.test:8080', windowsBypass: 'wininet' });
      expect(current).not.toHaveProperty('discoveryError');
      const direct = await discoverWindowsProxy(async (command) => command === 'reg' ? header : 'reset proxy');
      expect(direct).not.toHaveProperty('discoveryError');
      await expect(confirmSystemProxyReplacement('wininet', provisional, () => discoverWindowsProxy(async () => 'invalid')))
        .resolves.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the verified GNOME manual route even when KDE still has a PAC', async () => {
    const read = vi.fn(async (command: string, args: string[]) => {
      if (command !== 'gsettings') {
        return '2';
      }
      if (args[2] === 'mode') {
        return "'manual'";
      }
      if (args[2] === 'host') {
        return args[1].endsWith('.http') ? "'gnome.test'" : "''";
      }

      return args[2] === 'port' ? '3128' : "['printer', 'test']";
    });
    const discover = vi.fn();
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, read)).resolves.toEqual({
      http_proxy: 'http://gnome.test:3128', https_proxy: null, no_proxy: 'printer,test', source: 'linux-system'
    });
    expect(discover).not.toHaveBeenCalled();
  });

  it.each(['::1', '[::1]'])('confirms the complete GNOME endpoint and brackets %s once', async (host) => {
    let first = true;
    const read = async (_command: string, args: string[]) => {
      if (args[2] === 'mode') {
        return "'manual'";
      }
      if (args[2] === 'host' && args[1].endsWith('.http')) {
        const observed = first ? 'old.test' : host;
        first = false;

        return "'" + observed + "'";
      }

      return args[2] === 'port' ? '3128' : "''";
    };
    const confirm = () => confirmSystemProxyReplacement('linux', candidate, async () => candidate, read);
    await expect(confirm()).resolves.toBeNull();
    await expect(confirm()).resolves.toMatchObject({ http_proxy: 'http://[::1]:3128' });
  });

  it('preserves a port-qualified IPv6 bypass from the GNOME settings array', async () => {
    const read = async (_command: string, args: string[]) => {
      if (args[2] === 'mode') {
        return "'manual'";
      }
      if (args[2] === 'ignore-hosts') {
        return "@as ['[2001:db8::1]:8080', 'printer']";
      }

      return args[2] === 'port' ? '3128' : "'proxy.test'";
    };
    const config = await confirmSystemProxyReplacement('linux', candidate, async () => candidate, read);
    expect(config?.no_proxy).toBe('[2001:db8::1]:8080,printer');
    expect(matchesSystemBypass(new URL('http://[2001:db8::1]:8080'), config?.no_proxy)).toBe(true);
    expect(matchesSystemBypass(new URL('http://[2001:db8::1]:8081'), config?.no_proxy)).toBe(false);
  });

  it.each(['httpProxy', 'httpsProxy', 'NoProxyFor'])('requires a successful KDE manual read of %s', async (key) => {
    const read = (result?: string) => async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return "'none'";
      }
      if (args.at(-1) === 'ProxyType') {
        return '1';
      }

      return args.at(-1) === key ? result : '';
    };
    const incomplete = async () => ({ source: 'linux-system', http_proxy: null, https_proxy: null, no_proxy: null });
    await expect(confirmSystemProxyReplacement('linux', candidate, incomplete, read())).resolves.toBeNull();
    await expect(confirmSystemProxyReplacement('linux', candidate, incomplete, read('')))
      .resolves.toEqual({ ...await incomplete(), kdeBypass: 'exclude' });
  });

  it('does not combine an old KDE proxy with a changed bypass list', async () => {
    let reads = 0;
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return "'none'";
      }
      if (args.at(-1) === 'ProxyType') {
        return '1';
      }
      if (args.at(-1) === 'NoProxyFor') {
        return ++reads === 1 ? 'old.test' : 'new.test';
      }

      return 'proxy.test:8080';
    };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
  });

  it.each(['0', '2', '4'])('rejects a transient KDE manual endpoint between stable mode %s reads', async (mode) => {
    const read = async (command: string, args: string[]) =>
      command === 'gsettings' ? "'none'" : args.at(-1) === 'ProxyType' ? mode : '';
    const transient = { source: 'linux-system', http_proxy: 'http://disabled.test:3128' };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => transient, read, async () => null)).resolves.toBeNull();
    const environment = { source: 'environment', http_proxy: 'http://env.test:3128' };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => environment, read)).resolves.toBe(environment);
  });

  it.each([
    '"DESCRIPTION=notes HTTP_PROXY=other.test:3128"',
    "'DESCRIPTION=notes HTTP_PROXY=other.test:3128'",
    'DESCRIPTION="notes HTTP_PROXY=other.test:3128"',
    'DESCRIPTION=notes\\ HTTP_PROXY=other.test:3128',
    'OTHER_HTTP_PROXY=other.test:3128'
  ])('ignores proxy-looking text inside a systemd item %s', (extra) => {
    const line = 'DefaultEnvironment=HTTP_PROXY=proxy.test:8080 ' + extra + ' "NO_PROXY=foo.test bar.test"';
    expect(parseLinuxFallback(line)).toMatchObject({ http_proxy: 'http://proxy.test:8080', no_proxy: 'foo.test,bar.test' });
  });

  it.each(['\\x2e', '\\056', '\\u002e', '\\U0000002e'])('decodes systemd proxy escapes %s', (dot) => {
    const text = 'DefaultEnvironment="HTTP_PROXY=proxy' + dot + 'test:3128" DESCRIPTION=notes\\sHTTP_PROXY=other.test:8080';
    expect(parseLinuxFallback(text)).toMatchObject({ http_proxy: 'http://proxy.test:3128' });
  });

  it('decodes adjacent systemd bytes as UTF-8 and rejects invalid code points', () => {
    expect(parseLinuxFallback('DefaultEnvironment=HTTPS_PROXY=caf\\xc3\\xa9.test:3128'))
      .toMatchObject({ https_proxy: 'http://café.test:3128' });
    for (const invalid of ['\\x2', '\\x00', '\\uD800', '\\U00110000', '\\777', '\\xff']) {
      expect(parseLinuxFallback('DefaultEnvironment=HTTP_PROXY=bad' + invalid + '.test:3128')).toBeNull();
    }
  });

  it('retains valid proxy assignments alongside an invalid UTF-8 value', () => {
    expect(parseLinuxFallback('DefaultEnvironment=HTTP_PROXY=proxy:3128 OTHER=\\xff NO_PROXY=printer'))
      .toMatchObject({ http_proxy: 'http://proxy:3128', no_proxy: 'printer' });
  });

  it('flushes a continued proxy directive at EOF and between drop-ins', async () => {
    const first = 'DefaultEnvironment=HTTP_PROXY=proxy:8080 \\\n# trailing comment';
    expect(parseLinuxFallback(first)).toMatchObject({ http_proxy: 'http://proxy:8080' });
    const root = await mkdtemp(join(tmpdir(), 'bruno-systemd-eof-'));
    try {
      const directory = join(root, 'systemd/system.conf.d');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, '10-http.conf'), '[Manager]\n' + first);
      await writeFile(join(directory, '20-https.conf'), '[Manager]\nDefaultEnvironment=HTTPS_PROXY=secure:3128\\');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', https_proxy: 'http://secure:3128'
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies only Manager directives in each drop-in and retains ordered reset semantics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bruno-systemd-section-'));
    try {
      const directory = join(root, 'systemd/system.conf.d');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, '10-http.conf'), '[Manager]\nDefaultEnvironment=HTTP_PROXY=good.test:8080\n[Other]\nDefaultEnvironment=HTTP_PROXY=wrong.test:8080');
      await writeFile(join(directory, '20-https.conf'), 'DefaultEnvironment=HTTP_PROXY=unscoped.test:8080\n[Manager]\nDefaultEnvironment=HTTPS_PROXY=secure.test:3128');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({ http_proxy: 'http://good.test:8080', https_proxy: 'http://secure.test:3128' });
      await writeFile(join(directory, '30-reset.conf'), '[Manager]\nDefaultEnvironment=\nDefaultEnvironment=ALL_PROXY=final.test:3128');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({ http_proxy: 'http://final.test:3128', https_proxy: 'http://final.test:3128' });
      await writeFile(join(root, 'environment'), 'DefaultEnvironment=HTTP_PROXY=invalid.test:8080\nHTTP_PROXY=env.test:8080');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({ http_proxy: 'http://env.test:8080' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('assembles many short systemd continuation lines without rescanning the accumulated prefix', () => {
    const input = 'DefaultEnvironment=' + 'X=1 \\\n'.repeat(60000) + 'HTTP_PROXY=proxy.test:3128';
    expect(parseLinuxFallback(input)).toMatchObject({ http_proxy: 'http://proxy.test:3128' });
  });

  it('keeps complete quoted systemd assignments across continuations and resets empty directives', () => {
    const input = 'DefaultEnvironment="HTTP_PROXY=http://a=b@proxy.test:8080" \\\n# ignored\n  HTTPS_PROXY=secure.test:3128';
    expect(parseLinuxFallback(input)).toMatchObject({ http_proxy: 'http://a=b@proxy.test:8080', https_proxy: 'http://secure.test:3128' });
    expect(parseLinuxFallback(input + '\nDefaultEnvironment=')).toBeNull();
    expect(parseLinuxFallback('DefaultEnvironment="DESCRIPTION=notes HTTP_PROXY=other.test:3128')).toBeNull();
  });

  it('verifies environment-file and systemd fallback routes without trusting a transient desktop endpoint', async () => {
    const read = async (command: string) => command === 'gsettings' ? "'none'" : '0';
    const environment = parseLinuxFallback('export HTTP_PROXY="fallback.test:3128"\nNO_PROXY=localhost;printer');
    const systemd = parseLinuxFallback('[Manager]\nDefaultEnvironment=ALL_PROXY="fallback.test:3128" NO_PROXY="localhost;printer"');
    expect(environment).toEqual({ source: 'linux-system', http_proxy: 'http://fallback.test:3128',
      https_proxy: null, no_proxy: 'localhost,printer' });
    expect(systemd).toEqual({ ...environment, https_proxy: 'http://fallback.test:3128' });
    clearProxyEnvironment();
    try {
      for (const fallback of [environment!, systemd!]) {
        await expect(confirmSystemProxyReplacement('linux', candidate, async () => fallback, read, async () => fallback))
          .resolves.toBe(fallback);
        await expect(confirmSystemProxyReplacement('linux', candidate,
          async () => ({ ...fallback, http_proxy: 'http://stale.test:8080' }), read, async () => fallback))
          .resolves.toBeNull();
      }
      vi.stubEnv('https_proxy', 'http://process.test:8080');
      vi.stubEnv('no_proxy', 'process.test;localhost');
      const effective = { ...systemd!, source: 'linux-system + environment',
        https_proxy: 'http://process.test:8080', no_proxy: 'process.test,localhost' };
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => effective, read, async () => systemd))
        .resolves.toBe(effective);
      await expect(confirmSystemProxyReplacement('linux', candidate,
        async () => ({ ...effective, http_proxy: 'http://stale.test:8080' }), read, async () => systemd))
        .resolves.toBeNull();
      // The shared resolver uses http:// for scheme-less proxy variables
      // even for HTTPS targets. The extension overlays its route afterward.
      vi.stubEnv('https_proxy', 'process.test:8080');
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => effective, read, async () => systemd))
        .resolves.toBe(effective);
      vi.stubEnv('https_proxy', '');
      const bypassOnly = { ...systemd!, no_proxy: 'process.test,localhost' };
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => bypassOnly, read, async () => systemd))
        .resolves.toBe(bypassOnly);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the PAC when KDE enables it during rediscovery', async () => {
    let mode = '0';
    const read = async (command: string, args: string[]) =>
      command === 'gsettings' ? "'none'" : args.at(-1) === 'ProxyType' ? mode : 'http://new.test/pac';
    const rediscover = async () => {
      mode = '2';

      return candidate;
    };
    await expect(confirmSystemProxyReplacement('linux', candidate, rediscover, read)).resolves.toBeNull();
  });

  it('accepts the verified empty GNOME manual route even if KDE still has a PAC', async () => {
    const read = async (command: string, args: string[]) => {
      if (command !== 'gsettings') {
        return args.at(-1) === 'ProxyType' ? '2' : 'http://kde.test/pac';
      }
      const settings: Record<string, string> = { mode: "'manual'", host: "''", port: '8080', 'ignore-hosts': '@as []' };

      return settings[args[2]];
    };
    const empty = { source: 'linux-system', http_proxy: null, https_proxy: null, no_proxy: null };
    await expect(confirmSystemProxyReplacement('linux', empty, async () => empty, read)).resolves.toEqual(empty);
  });

  it.each(['http://proxy.test 8080', 'proxy.test 8080', 'http://proxy.test:8080'])('normalizes KDE endpoint %s on discovery and PAC replacement', async (endpoint) => {
    const snapshot = { source: 'linux-system', http_proxy: endpoint };
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return "'none'";
      }

      return args.at(-1) === 'ProxyType' ? '1' : args.at(-1) === 'httpProxy' ? endpoint : '';
    };
    clearProxyEnvironment();
    try {
      const current = await discoverSystemProxy(undefined, 'linux', read);
      expect(current.http_proxy).toBe('http://proxy.test:8080');
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => snapshot, read))
        .resolves.toMatchObject({ http_proxy: current.http_proxy });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([2, 3].flatMap((during) => ['httpProxy', 'httpsProxy', 'NoProxyFor', 'ReversedException'].map((key) => ({ during, key }))))(
    'rejects a change to KDE $key during GNOME check $during', async ({ key, during }) => {
      let checks = 0;
      const read = async (command: string, args: string[]) => {
        if (command === 'gsettings') {
          checks++;

          return "'none'";
        }
        if (args.at(-1) === 'ProxyType') {
          return '1';
        }

        const changed = args.at(-1) === key && checks >= during;

        return args.at(-1) === 'ReversedException' ? String(changed) : changed ? 'new.test:3128' : 'old.test:3128';
      };
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
    });

  it.each(['0', '1', '4'])('rechecks GNOME after confirming KDE mode %s before accepting the route', async (mode) => {
    let kdeReads = 0;
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return args[2] === 'mode' ? (kdeReads >= 2 ? "'auto'" : "'none'") : "'https://new.test/pac'";
      }
      if (args.at(-1) === 'ProxyType') {
        kdeReads++;

        return mode;
      }

      return args.at(-1) === 'ReversedException' ? 'false' : 'proxy.test 3128';
    };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
  });

  it.each(['0', '1', '4'].flatMap((mode) => [2, 3].map((during) => ({ mode, during }))))(
    'refuses KDE mode $mode when a PAC appears during GNOME check $during', async ({ mode, during }) => {
      let gnomeChecks = 0;
      const read = async (command: string, args: string[]) => {
        if (command === 'gsettings') {
          gnomeChecks++;

          return "'none'";
        }
        if (args.at(-1) === 'ProxyType') {
          return gnomeChecks >= during ? '2' : mode;
        }
        if (args.at(-1) === 'ReversedException') {
          return 'false';
        }

        return args.at(-1) === 'Proxy Config Script' ? 'http://kde.test/pac' : 'proxy.test 3128';
      };
      await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
    });

  it('keeps a stable KDE proxy-only list with the verified endpoint', async () => {
    const values: Record<string, string> = {
      ProxyType: '1', httpProxy: 'proxy.test 3128', httpsProxy: '', NoProxyFor: 'internal.test', ReversedException: 'true'
    };
    const read = async (command: string, args: string[]) => command === 'gsettings' ? "'none'" : values[args.at(-1)!];
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toMatchObject({
      http_proxy: 'http://proxy.test:3128', no_proxy: 'internal.test', kdeBypass: 'only'
    });
  });

  it('retains KDE exception polarity on ordinary refresh, respecting GNOME and process overrides', async () => {
    clearProxyEnvironment();
    const kde: Record<string, string> = {
      ProxyType: '1', httpProxy: 'proxy.test 3128', httpsProxy: '', NoProxyFor: 'internal.test', ReversedException: 'true'
    };
    const gnome: Record<string, string> = { mode: "'none'", host: "'desktop.test'", port: '8080', 'ignore-hosts': "['local']" };
    const read = async (command: string, args: string[]) => command === 'gsettings' ? gnome[args[2]] : kde[args.at(-1)!];
    const discover = () => discoverSystemProxy(undefined, 'linux', read);
    try {
      await expect(discover()).resolves.toMatchObject({
        http_proxy: 'http://proxy.test:3128', no_proxy: 'internal.test', kdeBypass: 'only'
      });
      delete kde.ReversedException;
      await expect(discover()).rejects.toThrow('discovery failed');
      kde.ReversedException = 'true';
      gnome.mode = "'manual'";
      const desktop = await discover();
      expect(desktop).toMatchObject({ http_proxy: 'http://desktop.test:8080', no_proxy: 'local' });
      expect(desktop.kdeBypass).toBeUndefined();
      gnome.mode = "'none'";
      vi.stubEnv('no_proxy', 'process.test');
      const processOverride = await discoverSystemProxy(undefined, 'linux', read);
      expect(processOverride.no_proxy).toBe('process.test');
      expect(processOverride.kdeBypass).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the available KDE 6 reader and ignores blank process overrides', async () => {
    clearProxyEnvironment();
    vi.stubEnv('http_proxy', '  ');
    vi.stubEnv('no_proxy', ', ; ');
    const settings: Record<string, string> = {
      ProxyType: '1', httpProxy: 'proxy.test 3128', httpsProxy: '', NoProxyFor: 'internal.test', ReversedException: 'true'
    };
    const read = async (command: string, args: string[]) => command === 'kreadconfig6' ? settings[args.at(-1)!] : null;
    try {
      await expect(discoverSystemProxy(undefined, 'linux', read)).resolves.toMatchObject({
        source: 'linux-system', http_proxy: 'http://proxy.test:3128', no_proxy: 'internal.test', kdeBypass: 'only'
      });
      expect(process.env.no_proxy).toBe(', ; ');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([true, false])('reads the KDE mode and exception list from the same config (kioslaverc present: %s)', async (native) => {
    clearProxyEnvironment();
    const values: Record<string, string> = {
      ProxyType: '1', httpProxy: 'proxy.test 3128', httpsProxy: '', NoProxyFor: 'internal.test', ReversedException: 'false'
    };
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return null;
      }
      if (args.includes('kioslaverc') !== native) {
        expect(args.at(-1)).toBe('ProxyType');

        return '';
      }

      return values[args.at(-1)!];
    };
    try {
      await expect(discoverSystemProxy(undefined, 'linux', read)).resolves.toMatchObject({
        source: 'linux-system', http_proxy: 'http://proxy.test:3128', no_proxy: 'internal.test', kdeBypass: 'exclude'
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('verifies a kioslaverc PAC missed by global discovery before returning it', async () => {
    const discover = (change: boolean) => {
      let reads = 0;

      return discoverSystemProxy(undefined, 'linux', async (command, args) => {
        if (command === 'gsettings') {
          return "'none'";
        }
        expect(args).toContain('kioslaverc');
        if (args.at(-1) === 'ProxyType') {
          return '2';
        }

        return change && reads++ ? 'https://other.test/pac' : 'https://proxy.test/pac';
      });
    };
    await expect(discover(false)).resolves.toMatchObject({ pacProvider: 'linux', pac_url: 'https://proxy.test/pac' });
    await expect(discover(true)).rejects.toThrow('discovery failed');
  });

  it.each([true, false])('observes GNOME changes during final KDE validation (changed=%s)', async (change) => {
    let checks = 0;
    let changed = false;
    const close = vi.fn();
    const monitorGnome = vi.fn(() => ({ changed: () => changed, close }));
    const settings: Record<string, string> = {
      ProxyType: '1', httpProxy: 'proxy.test 3128', httpsProxy: '', NoProxyFor: 'internal.test', ReversedException: ''
    };
    const read = Object.assign(async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        checks++;

        return "'none'";
      }
      if (checks === 3 && args.at(-1) === 'ReversedException') {
        changed = change;
      }

      return settings[args.at(-1)!];
    }, { monitorGnome });
    const result = await confirmSystemProxyReplacement('linux', candidate, async () => candidate, read);
    if (change) {
      expect(result).toBeNull();
    } else {
      expect(result?.http_proxy).toBe('http://proxy.test:3128');
    }
    expect(monitorGnome).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('retains a stable GNOME PAC on cold lookup and rejects a change during discovery', async () => {
    let reads = 0;
    const read = async (_command: string, args: string[]) =>
      args[2] === 'mode' ? "'auto'" : ++reads < 4 ? "'https://gnome.test/pac'" : "'https://other.test/pac'";
    await expect(discoverSystemProxy(undefined, 'linux', read)).resolves.toMatchObject({
      pac_url: 'https://gnome.test/pac', pacProvider: 'linux'
    });
    await expect(discoverSystemProxy(undefined, 'linux', read)).rejects.toThrow('discovery failed');
  });

  it.each([
    ["'https://gnome.test/pac'", 'https://gnome.test/pac'],
    ['"https://gnome.test/proxy\'s.pac"', "https://gnome.test/proxy's.pac"],
    ["'https://gnome.test/proxy\\'s.pac'", "https://gnome.test/proxy's.pac"],
    ["'file:///tmp/policy.pac\\ufeff'", 'file:///tmp/policy.pac\ufeff'],
    ["'https://gnome.test/\\u0070ac'", 'https://gnome.test/pac']
  ])('decodes a stable GVariant PAC URL %s', async (value, expected) => {
    const read = async (_command: string, args: string[]) => args[2] === 'mode' ? "'auto'" : value;
    await expect(discoverSystemProxy(undefined, 'linux', read)).resolves.toMatchObject({ pac_url: expected });
  });

  it.each(["'https://gnome.test/\\q'", "'unterminated", "'https://gnome.test/\\U00110000'"])(
    'rejects an invalid GVariant PAC string %s', async (value) => {
      const read = async (_command: string, args: string[]) => args[2] === 'mode' ? "'auto'" : value;
      await expect(discoverSystemProxy(undefined, 'linux', read)).rejects.toThrow('discovery failed');
    }
  );

  it.skipIf(process.platform === 'win32')('ignores a FIFO without blocking regular systemd proxy drop-ins', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bruno-systemd-'));
    try {
      const directory = join(root, 'systemd/system.conf.d');
      await mkdir(directory, { recursive: true });
      childProcess.execFileSync('mkfifo', [join(directory, '10-pipe.conf')], { timeout: 2000 });
      await writeFile(join(directory, '20-route.conf'), '[Manager]\nDefaultEnvironment=HTTP_PROXY=proxy.test:8080');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({ http_proxy: 'http://proxy.test:8080' });
      await writeFile(join(root, 'environment'), 'http_proxy=env.test:8081');
      await expect(readLinuxFallback(root)).resolves.toMatchObject({ http_proxy: 'http://env.test:8081' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['gnome', 'kde'])('preserves automatic discovery on cold lookup and PAC replacement for %s', async (desktop) => {
    const fallback = vi.fn(async () => candidate);
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return desktop === 'gnome' ? (args[2] === 'mode' ? "'auto'" : "''") : "'none'";
      }
      expect(desktop).toBe('kde');

      return '3';
    };
    const automatic = { source: 'linux-system', autoDetect: true, pacProvider: 'linux' };
    await expect(discoverSystemProxy(undefined, 'linux', read)).resolves.toMatchObject({ autoDetect: true, pacProvider: 'linux' });
    await expect(confirmSystemProxyReplacement('linux', candidate, fallback, read)).resolves.toMatchObject(automatic);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('caches absence only after confirmed inactive desktop providers and a completed fallback read', async () => {
    clearProxyEnvironment();
    try {
      const read = async (command: string) => command === 'gsettings' ? "'none'" : '0';
      const fallback = vi.fn(async () => null);
      await expect(discoverSystemProxy(undefined, 'linux', read, fallback)).resolves.toMatchObject({
        source: 'environment', confirmedNoProxy: true
      });
      expect(fallback).toHaveBeenCalledOnce();
      await expect(discoverSystemProxy(undefined, 'linux', read, async () => {
        throw new Error('fallback unavailable');
      })).rejects.toThrow('fallback unavailable');
      const absent = async (command: string) => command === 'gsettings' ? null : '0';
      await expect(discoverSystemProxy(undefined, 'linux', absent, fallback)).resolves.not.toHaveProperty('confirmedNoProxy');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('checks KDE when GNOME is absent or supplies no route', async () => {
    const discover = async () => candidate;
    for (const gnome of [null, "'none'", "'manual'"]) {
      const read = (kde: string) => async (command: string, args: string[]) => {
        if (command === 'gsettings') {
          return gnome === null || args[2] === 'mode' ? gnome : "''";
        }

        return args.at(-1) === 'ProxyType' ? kde : 'http://kde.test/pac';
      };
      await expect(confirmSystemProxyReplacement('linux', candidate, discover, read('2'))).resolves.toBeNull();
      await expect(confirmSystemProxyReplacement('linux', candidate, discover, read('0'))).resolves.toBe(candidate);
    }
    const emptyKdePac = async (command: string, args: string[]) =>
      command === 'gsettings' ? "'none'" : args.at(-1) === 'ProxyType' ? '2' : '';
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, emptyKdePac)).resolves.toBe(candidate);
    const missingSchema = async (command: string, args: string[]) =>
      command !== 'gsettings' ? '0' : args[0] === 'list-schemas' ? 'org.gnome.desktop.interface' : undefined;
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, missingSchema)).resolves.toBe(candidate);
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, async () => undefined)).resolves.toBeNull();
  });

  const kdeValue = (key: string, mode: string, config: { source: string; http_proxy?: string | null; https_proxy?: string | null; no_proxy?: string | null }) => {
    if (key === 'ProxyType') {
      return mode;
    }
    const settings: Record<string, string | null | undefined> = {
      httpProxy: config.http_proxy, httpsProxy: config.https_proxy, NoProxyFor: config.no_proxy
    };

    return settings[key] ?? '';
  };

  it.each([
    { mode: '0', current: candidate },
    { mode: '1', current: { source: 'linux-system', http_proxy: 'http://kde.test:8080', https_proxy: null, no_proxy: null } },
    { mode: '1', current: { source: 'linux-system', http_proxy: null, https_proxy: 'http://new.test:8080', no_proxy: 'local' } }
  ])('refreshes the KDE endpoint after checking proxy mode $mode ($current)', async ({ mode, current }) => {
    const manual = { source: 'linux-system', http_proxy: 'http://kde.test:8080' };
    let checked = false;
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return "'none'";
      }
      checked = true;

      return kdeValue(args.at(-1)!, mode, current);
    };
    const discover = async () => checked ? current : manual;
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, read)).resolves.toEqual(
      mode === '1' ? { ...current, kdeBypass: 'exclude' } : current
    );
  });

  it('discovers a newly enabled KDE manual proxy even when the provisional route is empty', async () => {
    const manual = { source: 'linux-system', http_proxy: 'http://new.test:3128', https_proxy: null, no_proxy: 'local' };
    let enabled = false;
    const read = async (command: string, args: string[]) => {
      if (command === 'gsettings') {
        return "'none'";
      }
      enabled = true;

      return kdeValue(args.at(-1)!, '1', manual);
    };
    const discover = async () => enabled ? manual : candidate;
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, read)).resolves.toEqual({ ...manual, kdeBypass: 'exclude' });
  });

  it('rejects a mixed observation when the PAC moves from KDE to GNOME', async () => {
    let moved = false;
    const read = async (command: string, args: string[]) => {
      if (command === 'kreadconfig5') {
        moved = true;

        return '0';
      }

      return args[2] === 'mode' ? (moved ? "'auto'" : "'none'") : "'http://gnome.test/pac'";
    };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
  });
});
