'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { renderCloudInit } = require('./cloudInit');
const {
  createMultipassRemoteHarness,
  parseMultipassInfoJson
} = require('./harness');
const {
  buildSshArgs,
  getTransportSshArgs,
  renderSshConfig
} = require('./sshConfig');

const samplePublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestPublicKeyMaterial tauren-test';

test('renderCloudInit produces valid Ubuntu first-boot config for vmuser', () => {
  const yaml = renderCloudInit({
    username: 'vmuser',
    publicKey: samplePublicKey
  });

  assert(yaml.startsWith('#cloud-config\n'));
  assert(yaml.includes('  - name: vmuser\n'));
  assert(yaml.includes(`      - ${samplePublicKey}\n`));
  assert(yaml.includes('curl -fsSL https://get.docker.com | SBX=1 sh'));
  assert(yaml.includes('  - bubblewrap\n'));
  assert(yaml.includes("['usermod', '-aG', 'docker', 'vmuser']"));

  assert.throws(
    () => renderCloudInit({ username: 'bad user', publicKey: samplePublicKey }),
    /Invalid Multipass cloud-init username/
  );
  assert.throws(
    () =>
      renderCloudInit({
        username: 'vmuser',
        publicKey: `${samplePublicKey}\ninjected: true`
      }),
    /Invalid SSH public key/
  );
});

test('renderSshConfig and buildSshArgs isolate OpenSSH from user config', () => {
  const config = renderSshConfig({
    hostAlias: 'tauren-test-vm',
    hostName: '10.10.0.42',
    username: 'vmuser',
    identityFile: '/tmp/tauren-keys/id_ed25519'
  });

  assert(config.includes('Host tauren-test-vm\n'));
  assert(config.includes('  HostName 10.10.0.42\n'));
  assert(config.includes('  User vmuser\n'));
  assert(config.includes('  IdentityFile "/tmp/tauren-keys/id_ed25519"\n'));
  assert(config.includes('  IdentitiesOnly yes\n'));
  assert(config.includes('  StrictHostKeyChecking no\n'));
  assert(config.includes('  UserKnownHostsFile /dev/null\n'));
  assert(config.includes('  BatchMode yes\n'));

  assert.deepEqual(getTransportSshArgs('/tmp/ssh_config'), [
    '-F',
    '/tmp/ssh_config'
  ]);
  assert.deepEqual(
    buildSshArgs('/tmp/ssh_config', 'tauren-test-vm', ['true']),
    ['-F', '/tmp/ssh_config', '-o', 'BatchMode=yes', 'tauren-test-vm', 'true']
  );
});

test('parseMultipassInfoJson extracts state and IPv4 address', () => {
  const json = JSON.stringify({
    info: {
      'tauren-remote-test': {
        state: 'Running',
        ipv4: ['10.203.10.55']
      }
    }
  });

  assert.deepEqual(parseMultipassInfoJson(json, 'tauren-remote-test'), {
    name: 'tauren-remote-test',
    state: 'Running',
    ipv4: '10.203.10.55'
  });

  assert.throws(
    () => parseMultipassInfoJson('not-json', 'tauren-remote-test'),
    /Failed to parse multipass info JSON/
  );
  assert.throws(
    () => parseMultipassInfoJson(json, 'missing-vm'),
    /did not include VM "missing-vm"/
  );
});

test('harness launches new VM, installs sbx tarball, verifies prereqs, cleans up, and disposes', async () => {
  const keyCacheDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tauren-mp-unit-keys-')
  );
  const calls = [];
  let vmLaunched = false;
  let launchInput;
  let sshAttempts = 0;

  async function fakeRun(executable, args, options) {
    calls.push([executable, ...args]);

    if (executable === 'ssh-keygen') {
      const fIndex = args.indexOf('-f');
      const privPath = args[fIndex + 1];
      await fs.writeFile(privPath, 'FAKE-PRIVATE-KEY\n', { mode: 0o600 });
      await fs.writeFile(`${privPath}.pub`, `${samplePublicKey}\n`);
      return { stdout: '', stderr: '' };
    }

    if (executable === 'multipass' && args[0] === 'info') {
      if (!vmLaunched) {
        throw new Error('instance does not exist');
      }
      return {
        stdout: JSON.stringify({
          info: {
            'unit-test-vm': { state: 'Running', ipv4: ['10.42.0.15'] }
          }
        }),
        stderr: ''
      };
    }

    if (executable === 'multipass' && args[0] === 'launch') {
      vmLaunched = true;
      launchInput = options?.input;
      return { stdout: '', stderr: '' };
    }

    if (executable === 'multipass' && (args[0] === 'transfer' || args[0] === 'exec' || args[0] === 'delete')) {
      return { stdout: '', stderr: '' };
    }

    if (executable === 'ssh') {
      const remoteCmd = args.slice(5);
      if (remoteCmd[0] === 'command' && remoteCmd[2] === 'sbx') {
        throw new Error('not found');
      }
      if (remoteCmd[0] === 'true') {
        sshAttempts += 1;
        if (sshAttempts === 1) {
          throw new Error('Connection refused');
        }
        return { stdout: '', stderr: '' };
      }
      if (remoteCmd[0] === 'docker' && remoteCmd[1] === 'version') {
        return { stdout: '27.5.1\n', stderr: '' };
      }
      if (remoteCmd[0] === 'sbx' && remoteCmd[1] === '--version') {
        return { stdout: 'sbx 0.52.0\n', stderr: '' };
      }
      if (remoteCmd[0] === 'sbx' && remoteCmd[1] === 'ls') {
        return {
          stdout: JSON.stringify([{ name: 'test-sbx-1' }, { name: 'keep-me' }]),
          stderr: ''
        };
      }
      if (remoteCmd[0] === 'docker' && remoteCmd[1] === 'ps') {
        return { stdout: 'cid-1\ncid-2\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }

    throw new Error(`Unexpected command: ${executable} ${args.join(' ')}`);
  }

  try {
    const harness = await createMultipassRemoteHarness({
      vmName: 'unit-test-vm',
      sbxTarballPath: '/tmp/sbx-linux-amd64.tar.gz',
      keyCacheDir,
      runCommand: fakeRun,
      sleep: async () => {}
    });

    assert.equal(harness.reused, false);
    assert.equal(harness.ipv4, '10.42.0.15');
    assert.deepEqual(harness.sshArgs, ['-F', harness.sshConfigPath]);

    const sshConfigText = await fs.readFile(harness.sshConfigPath, 'utf8');
    assert(sshConfigText.includes('HostName 10.42.0.15'));

    // Verifies launch (`--cloud-init -` via stdin) + tarball transfer + install happened.
    assert(
      calls.some(
        (c) =>
          c[0] === 'multipass' &&
          c[1] === 'launch' &&
          c.includes('--cloud-init') &&
          c.includes('-')
      )
    );
    assert(launchInput?.startsWith('#cloud-config\n'));
    assert(calls.some((c) => c[0] === 'multipass' && c[1] === 'transfer'));
    assert(calls.some((c) => c[0] === 'multipass' && c[1] === 'exec'));

    // Retries SSH reachability once and succeeds on attempt 2.
    await harness.verifySshReachable({ maxAttempts: 3, retryDelayMs: 0 });
    assert.equal(sshAttempts, 2);

    // Verifies Docker and sbx versions over SSH.
    const prereqs = await harness.verifyPrerequisites();
    assert.deepEqual(prereqs, {
      dockerVersion: '27.5.1',
      sbxVersion: 'sbx 0.52.0'
    });

    // Cleans up MCP registrations, prefix-matched sandboxes, and containers.
    await harness.cleanupTestResources({
      mcpRegistrations: [{ name: 'tauren-dc-test-sbx-1', sandbox: 'test-sbx-1' }],
      sandboxPrefix: 'test-sbx-',
      containerPrefix: 'tauren-dc-'
    });

    assert(
      calls.some(
        (c) =>
          c[0] === 'ssh' &&
          c.includes('unload') &&
          c.includes('tauren-dc-test-sbx-1')
      )
    );
    assert(
      calls.some(
        (c) =>
          c[0] === 'ssh' && c.includes('rm') && c.includes('test-sbx-1')
      )
    );
    assert(
      !calls.some((c) => c[0] === 'ssh' && c.includes('keep-me')),
      'Cleanup must not remove unrelated sandboxes'
    );
    assert(
      calls.some(
        (c) =>
          c[0] === 'ssh' &&
          c.includes('docker') &&
          c.includes('cid-1') &&
          c.includes('cid-2')
      )
    );

    await harness.dispose({ keepVm: false });
    assert(
      calls.some(
        (c) =>
          c[0] === 'multipass' &&
          c[1] === 'delete' &&
          c[2] === 'unit-test-vm' &&
          c[3] === '--purge'
      )
    );
  } finally {
    await fs.rm(keyCacheDir, { recursive: true, force: true });
  }
});

test('harness installs sbx via get.docker.com when missing and no tarball is present', async () => {
  const keyCacheDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tauren-mp-unit-getdocker-')
  );
  const calls = [];
  let sbxInstalled = false;

  async function fakeRun(executable, args) {
    calls.push([executable, ...args]);

    if (executable === 'ssh-keygen') {
      const fIndex = args.indexOf('-f');
      const privPath = args[fIndex + 1];
      await fs.writeFile(privPath, 'FAKE-PRIVATE-KEY\n', { mode: 0o600 });
      await fs.writeFile(`${privPath}.pub`, `${samplePublicKey}\n`);
      return { stdout: '', stderr: '' };
    }

    if (executable === 'multipass' && args[0] === 'info') {
      return {
        stdout: JSON.stringify({
          info: {
            'getdocker-vm': { state: 'Running', ipv4: ['10.42.0.77'] }
          }
        }),
        stderr: ''
      };
    }

    if (executable === 'multipass' && args[0] === 'exec') {
      sbxInstalled = true;
      return { stdout: '', stderr: '' };
    }

    if (executable === 'ssh') {
      const remoteCmd = args.slice(5);
      if (remoteCmd[0] === 'command' && remoteCmd[2] === 'sbx') {
        if (!sbxInstalled) {
          throw new Error('not found');
        }
        return { stdout: '/usr/local/bin/sbx\n', stderr: '' };
      }
      if (remoteCmd[0] === 'docker' && remoteCmd[1] === 'version') {
        return { stdout: '27.5.1\n', stderr: '' };
      }
      if (remoteCmd[0] === 'sbx' && remoteCmd[1] === '--version') {
        return { stdout: 'sbx 0.52.0\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }

    throw new Error(`Unexpected command: ${executable} ${args.join(' ')}`);
  }

  try {
    const harness = await createMultipassRemoteHarness({
      vmName: 'getdocker-vm',
      keyCacheDir,
      runCommand: fakeRun,
      sleep: async () => {}
    });

    const prereqs = await harness.verifyPrerequisites();
    assert.deepEqual(prereqs, {
      dockerVersion: '27.5.1',
      sbxVersion: 'sbx 0.52.0'
    });
    assert(
      calls.some(
        (c) =>
          c[0] === 'multipass' &&
          c[1] === 'exec' &&
          c.some((arg) =>
            arg.includes('curl -fsSL https://get.docker.com | sudo SBX=1 sh')
          )
      )
    );

    await harness.dispose({ keepVm: true });
  } finally {
    await fs.rm(keyCacheDir, { recursive: true, force: true });
  }
});

test('harness reuses an existing stopped VM and retains it when keepVm is true', async () => {
  const keyCacheDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tauren-mp-unit-reuse-')
  );
  const calls = [];
  let started = false;

  async function fakeRun(executable, args) {
    calls.push([executable, ...args]);

    if (executable === 'ssh-keygen') {
      const fIndex = args.indexOf('-f');
      const privPath = args[fIndex + 1];
      await fs.writeFile(privPath, 'FAKE-PRIVATE-KEY\n', { mode: 0o600 });
      await fs.writeFile(`${privPath}.pub`, `${samplePublicKey}\n`);
      return { stdout: '', stderr: '' };
    }

    if (executable === 'multipass' && args[0] === 'info') {
      return {
        stdout: JSON.stringify({
          info: {
            'reuse-vm': started
              ? { state: 'Running', ipv4: ['10.42.0.99'] }
              : { state: 'Stopped', ipv4: [] }
          }
        }),
        stderr: ''
      };
    }

    if (executable === 'multipass' && args[0] === 'start') {
      started = true;
      return { stdout: '', stderr: '' };
    }

    throw new Error(`Unexpected command: ${executable} ${args.join(' ')}`);
  }

  try {
    const harness = await createMultipassRemoteHarness({
      vmName: 'reuse-vm',
      keyCacheDir,
      runCommand: fakeRun,
      sleep: async () => {}
    });

    assert.equal(harness.reused, true);
    assert.equal(harness.ipv4, '10.42.0.99');
    assert(calls.some((c) => c[0] === 'multipass' && c[1] === 'start'));
    assert(!calls.some((c) => c[0] === 'multipass' && c[1] === 'launch'));

    await harness.dispose({ keepVm: true });
    assert(!calls.some((c) => c[0] === 'multipass' && c[1] === 'delete'));
  } finally {
    await fs.rm(keyCacheDir, { recursive: true, force: true });
  }
});
