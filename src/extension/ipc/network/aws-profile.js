// Only the SDK reads profile files, executes credential_process commands
// and validates their output. Return only the fields needed for signing.
const { execFile } = require('child_process');
const { isAbsolute, join } = require('path');

// The parent normally stops the worker tree. If its IPC channel disappears
// unexpectedly, the detached worker must stop its own tree instead.
const stopTree = () => {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    if (root && isAbsolute(root)) {
      execFile(join(root, 'System32', 'taskkill.exe'), ['/PID', String(process.pid), '/T', '/F'], {
        windowsHide: true, timeout: 5000
      }, () => { process.exitCode = 1; });
    } else {
      process.exitCode = 1;
    }
  } else {
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      process.exitCode = 1;
    }
  }
};
process.once('disconnect', stopTree);

const { fromIni } = require('@aws-sdk/credential-providers');

process.once('message', async (options) => {
  let result;
  try {
    const { accessKeyId, secretAccessKey, sessionToken } = await fromIni(options)();
    result = { accessKeyId, secretAccessKey, sessionToken };
  } catch {
    // Provider errors can contain commands and credentials.
    result = 'provider-error';
  }
  if (!process.connected) {
    return;
  }
  process.send(result, (error) => {
    if (error) {
      stopTree();

      return;
    }
    // A completed provider is no longer an active credential command.
    process.removeListener('disconnect', stopTree);
    if (process.connected) {
      process.disconnect();
    }
  });
});
