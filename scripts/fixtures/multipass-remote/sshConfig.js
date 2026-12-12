/**
 * Ephemeral SSH keypair and temporary OpenSSH config helpers for the Multipass
 * Remote - SSH integration test tier.
 *
 * The Multipass test harness treats a local Ubuntu VM as a stand-in for a
 * remote Linux development host. Instead of tunneling through `multipass exec`,
 * host-side tests connect over standard OpenSSH (`ssh -F <temp-ssh-config>
 * -o BatchMode=yes tauren-test-vm ...`) so they exercise the exact same
 * OpenSSH transport, quoting, and nested `ssh -T <host> ssh -T <sandbox>.sbx`
 * code paths that Tauren uses in Remote - SSH windows.
 *
 * Generating an ephemeral Ed25519 keypair and writing a self-contained
 * temporary SSH config (`IdentitiesOnly yes`, `StrictHostKeyChecking no`,
 * `UserKnownHostsFile /dev/null`) keeps automated test runs non-interactive
 * and avoids reading or modifying the developer's `~/.ssh/config`, keys, or
 * `known_hosts`.
 */
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

/**
 * Generates an ephemeral Ed25519 SSH keypair inside `directory` without
 * touching the user's `~/.ssh` directory.
 *
 * @param {string} directory Directory where `id_ed25519` and `.pub` are saved.
 * @param {object} [options]
 * @param {string} [options.sshKeygenPath='ssh-keygen'] Keygen executable path.
 * @param {Function} [options.runCommand] Optional command runner for unit tests.
 * @returns {Promise<{privateKeyPath: string, publicKeyPath: string, publicKey: string}>}
 */
async function generateSshKeypair(
  directory,
  { sshKeygenPath = 'ssh-keygen', runCommand = defaultRunCommand } = {}
) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const privateKeyPath = path.join(directory, 'id_ed25519');
  const publicKeyPath = `${privateKeyPath}.pub`;

  // Remove any stale pair in this directory so `ssh-keygen` never prompts
  // interactively to overwrite an existing key file.
  await fs.rm(privateKeyPath, { force: true });
  await fs.rm(publicKeyPath, { force: true });

  await runCommand(sshKeygenPath, [
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    'tauren-multipass-test',
    '-f',
    privateKeyPath
  ]);

  await fs.chmod(privateKeyPath, 0o600);
  const publicKey = (await fs.readFile(publicKeyPath, 'utf8')).trim();
  return { privateKeyPath, publicKeyPath, publicKey };
}

/**
 * Loads an existing cached keypair from `directory`, or generates a new one
 * when no cached pair is present.
 */
async function ensureSshKeypair(directory, options = {}) {
  const privateKeyPath = path.join(directory, 'id_ed25519');
  const publicKeyPath = `${privateKeyPath}.pub`;

  try {
    const [privStat, publicKey] = await Promise.all([
      fs.stat(privateKeyPath),
      fs.readFile(publicKeyPath, 'utf8')
    ]);

    if (privStat.isFile() && publicKey.trim()) {
      await fs.chmod(privateKeyPath, 0o600);
      return {
        privateKeyPath,
        publicKeyPath,
        publicKey: publicKey.trim()
      };
    }
  } catch {
    // Fall through and generate a fresh ephemeral keypair.
  }

  return generateSshKeypair(directory, options);
}

/**
 * Renders a self-contained OpenSSH client config targeting the Multipass VM.
 * Passing this file via `ssh -F <path>` exercises standard OpenSSH without
 * reading or modifying the developer's `~/.ssh/config` or `known_hosts`.
 */
function renderSshConfig({
  hostAlias = 'tauren-test-vm',
  hostName,
  username = 'vmuser',
  identityFile,
  port = 22
}) {
  validateConfigToken('hostAlias', hostAlias);
  validateConfigToken('hostName', hostName);
  validateConfigToken('username', username);

  if (!identityFile || /[\r\n"]/.test(identityFile)) {
    throw new Error('Invalid SSH identityFile path for temporary SSH config.');
  }

  const lines = [
    `Host ${hostAlias}`,
    `  HostName ${hostName}`,
    `  User ${username}`,
    `  Port ${port}`,
    `  IdentityFile "${identityFile}"`,
    '  IdentitiesOnly yes',
    '  StrictHostKeyChecking no',
    '  UserKnownHostsFile /dev/null',
    '  BatchMode yes',
    '  ConnectTimeout 10',
    ''
  ];

  return lines.join('\n');
}

/**
 * Writes the temporary OpenSSH config file with `0600` permissions and returns
 * its absolute path.
 */
async function writeTempSshConfig(directory, options) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const sshConfigPath = path.join(directory, 'ssh_config');
  const content = renderSshConfig(options);
  await fs.writeFile(sshConfigPath, content, { mode: 0o600 });
  await fs.chmod(sshConfigPath, 0o600);
  return sshConfigPath;
}

/**
 * Returns the `-F <temp-ssh-config>` argument pair to pass through
 * `SandboxHostTransport`'s `sshArgs` seam in Remote - SSH integration tests.
 */
function getTransportSshArgs(sshConfigPath) {
  return ['-F', sshConfigPath];
}

/**
 * Builds the non-interactive OpenSSH argument vector for invoking a remote
 * command on the Multipass VM.
 */
function buildSshArgs(sshConfigPath, hostAlias, remoteCommandArgs = []) {
  return [
    '-F',
    sshConfigPath,
    '-o',
    'BatchMode=yes',
    hostAlias,
    ...remoteCommandArgs
  ];
}

async function defaultRunCommand(executable, args) {
  return execFileAsync(executable, args, {
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL'
  });
}

function validateConfigToken(name, value) {
  if (typeof value !== 'string' || !value.trim() || /[\s"'#]/.test(value)) {
    throw new Error(`Invalid SSH config ${name}: ${String(value)}`);
  }
}

module.exports = {
  buildSshArgs,
  ensureSshKeypair,
  generateSshKeypair,
  getTransportSshArgs,
  renderSshConfig,
  writeTempSshConfig
};
