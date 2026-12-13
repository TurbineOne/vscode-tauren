'use strict';

/**
 * Renders a `#cloud-config` file passed to `multipass launch --cloud-init`
 * when creating a local Multipass Ubuntu VM.
 *
 * `cloud-init` is Ubuntu's built-in first-boot provisioning tool (not a cloud
 * service). A fresh local Multipass VM only accepts `multipass exec` by
 * default, so this first-boot config creates a dedicated SSH user (`vmuser`),
 * installs the test harness's ephemeral SSH public key, installs `bubblewrap`,
 * Docker, and `sbx` (via `https://get.docker.com` with `SBX=1`), and enables
 * `ssh` and `docker` so host-side tests can connect over standard OpenSSH
 * (`ssh -F <temp-ssh-config>`).
 *
 * @param {object} options
 * @param {string} [options.username='vmuser'] Dedicated SSH user inside the VM.
 * @param {string} options.publicKey Single-line OpenSSH public key to authorize.
 * @param {boolean} [options.installDockerAndSbx=true] Whether to install Docker
 *   and `sbx` on first boot via `curl -fsSL https://get.docker.com | SBX=1 sh`.
 * @param {boolean} [options.installBubblewrap=true] Whether to install `bwrap`.
 * @returns {string} Valid `#cloud-config` YAML text.
 */
function renderCloudInit({
  username = 'vmuser',
  publicKey,
  installDockerAndSbx = true,
  installBubblewrap = true
}) {
  validateUsername(username);
  const normalizedKey = validatePublicKey(publicKey);

  // Baseline packages needed inside the local Ubuntu VM for SSH, git,
  // JSON parsing, and devcontainer isolation tests. Docker is installed via
  // `get.docker.com` (`docker-ce`) rather than Ubuntu's `docker.io` to avoid
  // package conflicts with `SBX=1`.
  const packages = [
    'ca-certificates',
    'curl',
    'git',
    'jq',
    'nodejs',
    'openssh-server'
  ];

  if (installBubblewrap) {
    packages.push('bubblewrap');
  }

  // First-boot commands ensure `sshd` is active, install Docker + `sbx`,
  // enable `docker`, and add `vmuser` to the `docker` group.
  const runcmd = [
    ['systemctl', 'enable', '--now', 'ssh']
  ];

  if (installDockerAndSbx) {
    runcmd.push(
      [
        'bash',
        '-lc',
        'curl -fsSL https://get.docker.com | SBX=1 sh'
      ],
      ['systemctl', 'enable', '--now', 'docker'],
      ['usermod', '-aG', 'docker', username]
    );
  }

  const lines = [
    '#cloud-config',
    'package_update: true',
    'packages:',
    ...packages.map((pkg) => `  - ${pkg}`),
    'groups:',
    '  - docker',
    'users:',
    '  - default',
    `  - name: ${username}`,
    '    shell: /bin/bash',
    '    groups: [sudo, docker]',
    '    sudo: ALL=(ALL) NOPASSWD:ALL',
    '    lock_passwd: true',
    '    ssh_authorized_keys:',
    `      - ${normalizedKey}`,
    'runcmd:',
    ...runcmd.map((cmd) => `  - [${cmd.map(formatYamlSingleQuoted).join(', ')}]`),
    ''
  ];

  return lines.join('\n');
}

function validateUsername(username) {
  const valid =
    typeof username === 'string' &&
    /^[a-z_][a-z0-9_-]{0,31}$/.test(username);
  if (!valid) {
    throw new Error(
      `Invalid Multipass cloud-init username: ${String(username)}`
    );
  }
}

function validatePublicKey(publicKey) {
  const trimmed = typeof publicKey === 'string' ? publicKey.trim() : '';
  const valid =
    trimmed.length > 0 &&
    !/[\r\n]/.test(trimmed) &&
    /^(?:ssh-|ecdsa-|sk-)/.test(trimmed);
  if (!valid) {
    throw new Error('Invalid SSH public key for Multipass cloud-init.');
  }
  return trimmed;
}

function formatYamlSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

module.exports = {
  renderCloudInit
};
