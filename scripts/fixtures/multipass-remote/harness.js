/**
 * Shared Multipass Remote - SSH integration test harness.
 *
 * Manages a single local Ubuntu Multipass VM shared across a test suite so
 * Remote - SSH, Docker devcontainer discovery, `sbx` lifecycle, and `bwrap`
 * MCP bridge tests can run end to end over real OpenSSH without paying VM
 * boot overhead on every test case. Per-test containers, sandboxes, and MCP
 * registrations are cleaned up between tests while keeping the suite VM alive.
 *
 * `sbx` installation inside the VM works automatically with zero configuration:
 * 1. Fresh VM: `cloud-init` installs Docker and `sbx` on first boot via
 *    `curl -fsSL https://get.docker.com | SBX=1 sh` (no env vars required).
 * 2. Reused VM missing `sbx`: `ensureSbxInstalled()` installs from an optional
 *    tarball (`sbxTarballPath` or `/tmp/sbx/sbx.tar.gz` if present), or falls
 *    back to `curl -fsSL https://get.docker.com | sudo SBX=1 sh`.
 * 3. Pre-provisioned VM: if `sbx` is already on `PATH`, installation is skipped.
 */
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { renderCloudInit } = require('./cloudInit');
const {
  buildSshArgs,
  ensureSshKeypair,
  getTransportSshArgs,
  writeTempSshConfig
} = require('./sshConfig');

const defaultVmName = 'tauren-remote-test';
const defaultHostAlias = 'tauren-test-vm';
const defaultUsername = 'vmuser';
const defaultImage = '24.04';
const defaultCachedTarballPath = '/tmp/sbx/sbx.tar.gz';

/**
 * Parses the JSON output of `multipass info <vmName> --format json` and
 * extracts the VM state and first IPv4 address.
 *
 * @param {string} stdout Raw JSON string returned by `multipass info`.
 * @param {string} vmName Expected Multipass instance name.
 * @returns {{name: string, state: string, ipv4: string | undefined}}
 */
function parseMultipassInfoJson(stdout, vmName) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Failed to parse multipass info JSON for ${vmName}.`,
      { cause: error }
    );
  }

  const record = parsed?.info?.[vmName];
  if (!record || typeof record !== 'object') {
    throw new Error(`Multipass info response did not include VM "${vmName}".`);
  }

  const ipv4List = Array.isArray(record.ipv4) ? record.ipv4 : [];
  const ipv4 = ipv4List.find(
    (entry) => typeof entry === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(entry)
  );

  return {
    name: vmName,
    state: typeof record.state === 'string' ? record.state : 'Unknown',
    ipv4
  };
}

/**
 * Launches or reuses one named Multipass VM for a test suite, resolves its
 * IPv4 address, optionally installs `sbx` from a host tarball, and writes a
 * temporary OpenSSH config file (`-F <path>`).
 *
 * @param {object} [options]
 * @param {string} [options.vmName] Named VM reused across the test suite.
 * @param {string} [options.hostAlias] SSH Host alias in the temporary config.
 * @param {string} [options.username] Dedicated Linux SSH user inside the VM.
 * @param {string} [options.image] Ubuntu release passed to `multipass launch`.
 * @param {string|number} [options.cpus] vCPU count when launching a new VM.
 * @param {string} [options.memory] Memory size when launching a new VM.
 * @param {string} [options.disk] Disk size when launching a new VM.
 * @param {string} [options.sbxTarballPath] Host path to an `sbx` `.tar.gz`
 *   archive to install into `/usr/local/bin/sbx` if `sbx` is missing.
 * @param {string} [options.multipassPath] Path to the `multipass` executable.
 * @param {string} [options.sshPath] Path to the `ssh` executable.
 * @param {string} [options.sshKeygenPath] Path to the `ssh-keygen` executable.
 * @param {string} [options.keyCacheDir] Directory storing the suite keypair.
 * @param {Function} [options.runCommand] Injectable command runner for tests.
 * @param {Function} [options.sleep] Injectable delay helper for polling tests.
 * @returns {Promise<MultipassRemoteHarness>}
 */
async function createMultipassRemoteHarness(options = {}) {
  const vmName =
    options.vmName || process.env.TAUREN_MULTIPASS_VM || defaultVmName;
  const hostAlias = options.hostAlias || defaultHostAlias;
  const username = options.username || defaultUsername;
  const image = options.image || defaultImage;
  const cpus = String(options.cpus || '2');
  const memory = options.memory || '4G';
  const disk = options.disk || '20G';
  const sbxTarballPath =
    options.sbxTarballPath || process.env.TAUREN_MULTIPASS_SBX_TARBALL;
  const multipassPath =
    options.multipassPath || process.env.MULTIPASS_PATH || 'multipass';
  const sshPath = options.sshPath || process.env.SSH_PATH || 'ssh';
  const sshKeygenPath = options.sshKeygenPath || 'ssh-keygen';
  const runCommand = options.runCommand || defaultRunCommand;
  const sleep = options.sleep || defaultSleep;

  const keyCacheDir =
    options.keyCacheDir ||
    path.join(os.tmpdir(), 'tauren-multipass-keys', vmName);
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tauren-multipass-ssh-')
  );

  try {
    const keypair = await ensureSshKeypair(keyCacheDir, {
      sshKeygenPath,
      runCommand
    });

    const existing = await inspectVmIfExists(multipassPath, vmName, runCommand);
    let reused = false;

    if (!existing) {
      const cloudInitYaml = renderCloudInit({
        username,
        publicKey: keypair.publicKey,
        installDockerAndSbx: !sbxTarballPath
      });

      // Pipe cloud-init via stdin (`--cloud-init -`) because Ubuntu's
      // Snap-confined `multipass` cannot read files under `/tmp`.
      await runCommand(
        multipassPath,
        [
          'launch',
          image,
          '--name',
          vmName,
          '--cpus',
          cpus,
          '--memory',
          memory,
          '--disk',
          disk,
          '--cloud-init',
          '-'
        ],
        { timeoutMs: 600_000, input: cloudInitYaml }
      );
    } else {
      reused = true;
      if (existing.state !== 'Running') {
        await runCommand(multipassPath, ['start', vmName], {
          timeoutMs: 120_000
        });
      }
    }

    const ipv4 = await waitForVmIpv4(multipassPath, vmName, runCommand, sleep);
    const sshConfigPath = await writeTempSshConfig(tempDir, {
      hostAlias,
      hostName: ipv4,
      username,
      identityFile: keypair.privateKeyPath
    });

    const harness = new MultipassRemoteHarness({
      vmName,
      hostAlias,
      username,
      ipv4,
      reused,
      sbxTarballPath,
      sshConfigPath,
      tempDir,
      keyCacheDir,
      multipassPath,
      sshPath,
      runCommand,
      sleep
    });

    if (sbxTarballPath) {
      await harness.ensureSbxInstalled(sbxTarballPath);
    }

    return harness;
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

class MultipassRemoteHarness {
  constructor(config) {
    /** Multipass VM instance name shared across the test suite. */
    this.vmName = config.vmName;
    /** SSH Host alias written into `sshConfigPath` (default `tauren-test-vm`). */
    this.hostAlias = config.hostAlias;
    /** Dedicated non-root Linux user inside the VM. */
    this.username = config.username;
    /** Resolved IPv4 address of the VM from `multipass info`. */
    this.ipv4 = config.ipv4;
    /** True when an existing VM was reused rather than freshly launched. */
    this.reused = config.reused;
    /** Path to the temporary OpenSSH config file passed via `-F`. */
    this.sshConfigPath = config.sshConfigPath;
    /** Argument pair `['-F', sshConfigPath]` for `SandboxHostTransport`. */
    this.sshArgs = getTransportSshArgs(config.sshConfigPath);
    /** Per-run temp directory holding `ssh_config` and rendered `cloud-init`. */
    this.tempDir = config.tempDir;
    /** Directory storing the suite's cached ephemeral SSH keypair. */
    this.keyCacheDir = config.keyCacheDir;
    /** Optional host path to an `sbx` tarball override. */
    this.sbxTarballPath = config.sbxTarballPath;
    this.multipassPath = config.multipassPath;
    this.sshPath = config.sshPath;
    this.runCommand = config.runCommand;
    this.sleep = config.sleep;
  }

  /**
   * Executes a command inside the VM over non-interactive OpenSSH using the
   * temporary `-F <sshConfigPath>` file (never modifying `~/.ssh/config`).
   */
  async execSsh(remoteArgs, { timeoutMs = 60_000 } = {}) {
    const args = buildSshArgs(this.sshConfigPath, this.hostAlias, remoteArgs);
    return this.runCommand(this.sshPath, args, { timeoutMs });
  }

  /**
   * Verifies non-interactive OpenSSH connectivity by running
   * `ssh -F <temp-ssh-config> -o BatchMode=yes <hostAlias> true`, retrying
   * briefly while a newly booted VM finishes starting `sshd`.
   */
  async verifySshReachable({ maxAttempts = 20, retryDelayMs = 2000 } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.execSsh(['true'], { timeoutMs: 15_000 });
        return;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await this.sleep(retryDelayMs);
        }
      }
    }

    throw new Error(
      `SSH reachability check failed for ${this.hostAlias} (${this.ipv4}) ` +
        `after ${maxAttempts} attempts.`,
      { cause: lastError }
    );
  }

  /**
   * Ensures `sbx` (and Docker) are installed inside the VM. If `sbx` is
   * already on `PATH`, returns `false`. Otherwise installs from an explicit
   * tarball or `/tmp/sbx/sbx.tar.gz` when present, falling back to
   * `curl -fsSL https://get.docker.com | sudo SBX=1 sh`.
   */
  async ensureSbxInstalled(tarballPath = this.sbxTarballPath) {
    const existing = await this.execSshBestEffort(['command', '-v', 'sbx']);
    if (existing?.stdout?.trim()) {
      return false;
    }

    const resolvedTarball = await resolveOptionalTarball(tarballPath);

    if (resolvedTarball) {
      const remoteTarball = '/tmp/tauren-sbx-install.tar';

      await this.runCommand(
        this.multipassPath,
        ['transfer', resolvedTarball, `${this.vmName}:${remoteTarball}`],
        { timeoutMs: 120_000 }
      );

      const extractScript = [
        'set -euo pipefail',
        'tmpdir=$(mktemp -d)',
        'trap "rm -rf \\"$tmpdir\\" /tmp/tauren-sbx-install.tar" EXIT',
        `tar -xf ${remoteTarball} -C "$tmpdir"`,
        'bin=$(find "$tmpdir" -type f -name sbx | head -n 1)',
        'test -n "$bin"',
        'sudo install -m 0755 "$bin" /usr/local/bin/sbx'
      ].join('; ');

      await this.runCommand(
        this.multipassPath,
        ['exec', this.vmName, '--', 'bash', '-lc', extractScript],
        { timeoutMs: 120_000 }
      );

      return true;
    }

    const installScript = [
      'set -euo pipefail',
      'curl -fsSL https://get.docker.com | sudo SBX=1 sh',
      'sudo systemctl enable --now docker',
      `sudo usermod -aG docker ${this.username}`
    ].join('; ');

    await this.runCommand(
      this.multipassPath,
      ['exec', this.vmName, '--', 'bash', '-lc', installScript],
      { timeoutMs: 300_000 }
    );

    return true;
  }

  /**
   * Ensures `node` is installed inside the VM (needed to execute the staged
   * `devcontainerMcp.js` stdio MCP server on reused VMs created before
   * `nodejs` was added to cloud-init).
   */
  async ensureNodeInstalled() {
    const check = await this.execSshBestEffort(['command', '-v', 'node']);
    if (check?.stdout.trim()) {
      return false;
    }

    await this.runCommand(
      this.multipassPath,
      [
        'exec',
        this.vmName,
        '--',
        'bash',
        '-lc',
        'sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs'
      ],
      { timeoutMs: 180_000 }
    );
    return true;
  }

  /**
   * Verifies that Docker, `sbx`, and `node` are installed and reachable by
   * `vmuser` inside the Multipass VM over OpenSSH. Missing `sbx` or `node`
   * are installed automatically before checking.
   *
   * @returns {Promise<{dockerVersion: string, sbxVersion: string}>}
   */
  async verifyPrerequisites() {
    await this.ensureSbxInstalled();
    await this.ensureNodeInstalled();

    let dockerVersion;
    try {
      const dockerResult = await this.execSsh(
        ['docker', 'version', '--format', '{{.Server.Version}}'],
        { timeoutMs: 20_000 }
      );
      dockerVersion = dockerResult.stdout.trim();
      if (!dockerVersion) {
        throw new Error('docker version returned an empty server version.');
      }
    } catch (error) {
      throw new Error(
        `Docker is not reachable inside Multipass VM "${this.vmName}" as ` +
          `"${this.username}". Ensure docker is running and ${this.username} ` +
          'belongs to the docker group.',
        { cause: error }
      );
    }

    let sbxVersion;
    try {
      const sbxResult = await this.execSsh(['sbx', '--version'], {
        timeoutMs: 20_000
      });
      sbxVersion = sbxResult.stdout.trim();
      if (!sbxVersion) {
        throw new Error('sbx --version returned empty output.');
      }
    } catch (error) {
      throw new Error(
        `sbx is not reachable inside Multipass VM "${this.vmName}" as ` +
          `"${this.username}" after installation.`,
        { cause: error }
      );
    }

    return { dockerVersion, sbxVersion };
  }

  /**
   * Cleans up per-test Docker containers, `sbx` sandboxes, and `sbx mcp`
   * registrations inside the shared VM between test cases. Missing resources
   * are ignored so cleanup is safe to call from `finally` / `afterEach` hooks.
   *
   * @param {object} [targets]
   * @param {string[]} [targets.containerIds] Specific container names or IDs.
   * @param {string} [targets.containerPrefix] Remove containers matching prefix.
   * @param {string[]} [targets.sandboxNames] Specific `sbx` sandbox names.
   * @param {string} [targets.sandboxPrefix] Remove sandboxes matching prefix.
   * @param {Array<{name: string, sandbox?: string}>} [targets.mcpRegistrations]
   *   Specific `sbx mcp` registrations to unload and remove.
   */
  async cleanupTestResources({
    containerIds = [],
    containerPrefix,
    sandboxNames = [],
    sandboxPrefix,
    mcpRegistrations = []
  } = {}) {
    // Unload and remove per-test MCP registrations first so sandboxes do not
    // retain stale gateway bindings.
    for (const registration of mcpRegistrations) {
      if (registration.sandbox) {
        await this.execSshBestEffort([
          'sbx',
          'mcp',
          'unload',
          registration.name,
          '--sandbox',
          registration.sandbox
        ]);
      }
      await this.execSshBestEffort(['sbx', 'mcp', 'rm', '--force', registration.name]);
    }

    // Collect explicit and prefix-matched sandboxes.
    const sandboxesToRemove = new Set(sandboxNames);
    if (sandboxPrefix) {
      const listed = await this.listSandboxesBestEffort();
      for (const name of listed) {
        if (name.startsWith(sandboxPrefix)) {
          sandboxesToRemove.add(name);
        }
      }
    }

    for (const sandboxName of sandboxesToRemove) {
      await this.execSshBestEffort(['sbx', 'rm', '-f', sandboxName]);
    }

    // Collect explicit and prefix-matched Docker containers.
    const containersToRemove = new Set(containerIds);
    if (containerPrefix) {
      const listed = await this.execSshBestEffort([
        'docker',
        'ps',
        '-aq',
        '--filter',
        `name=${containerPrefix}`
      ]);
      if (listed?.stdout) {
        for (const id of listed.stdout.split(/\r?\n/)) {
          const trimmed = id.trim();
          if (trimmed) {
            containersToRemove.add(trimmed);
          }
        }
      }
    }

    if (containersToRemove.size > 0) {
      await this.execSshBestEffort([
        'docker',
        'rm',
        '-f',
        ...Array.from(containersToRemove)
      ]);
    }
  }

  /**
   * Removes the temporary SSH config directory. By default (`keepVm = true`,
   * unless `TAUREN_MULTIPASS_KEEP_VM=0`), the suite VM is retained across test
   * files so `sbx login` and pulled Docker images persist, while each test
   * cleans up its own containers, sandboxes, MCP registrations, and temp files
   * in its `finally` block. Pass `{ keepVm: false }` or set
   * `TAUREN_MULTIPASS_KEEP_VM=0` to delete and purge the VM.
   */
  async dispose({
    keepVm = process.env.TAUREN_MULTIPASS_KEEP_VM !== '0'
  } = {}) {
    await fs.rm(this.tempDir, { recursive: true, force: true });

    if (!keepVm) {
      await this.runCommand(
        this.multipassPath,
        ['delete', this.vmName, '--purge'],
        { timeoutMs: 120_000 }
      );
      await fs.rm(this.keyCacheDir, { recursive: true, force: true });
    }
  }

  async execSshBestEffort(remoteArgs) {
    try {
      return await this.execSsh(remoteArgs, { timeoutMs: 30_000 });
    } catch {
      return undefined;
    }
  }

  async listSandboxesBestEffort() {
    const result = await this.execSshBestEffort(['sbx', 'ls', '--json']);
    if (!result?.stdout) {
      return [];
    }

    try {
      const parsed = JSON.parse(result.stdout);
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.vms)
          ? parsed.vms
          : Array.isArray(parsed?.sandboxes)
            ? parsed.sandboxes
            : [];
      return items
        .map((item) => (typeof item === 'string' ? item : item?.name))
        .filter((name) => typeof name === 'string' && name.length > 0);
    } catch {
      return [];
    }
  }
}

async function inspectVmIfExists(multipassPath, vmName, runCommand) {
  try {
    const { stdout } = await runCommand(
      multipassPath,
      ['info', vmName, '--format', 'json'],
      { timeoutMs: 30_000 }
    );
    return parseMultipassInfoJson(stdout, vmName);
  } catch {
    return undefined;
  }
}

async function waitForVmIpv4(
  multipassPath,
  vmName,
  runCommand,
  sleep,
  { maxAttempts = 15, retryDelayMs = 2000 } = {}
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const info = await inspectVmIfExists(multipassPath, vmName, runCommand);
    if (info?.ipv4) {
      return info.ipv4;
    }

    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }

  throw new Error(
    `Multipass VM "${vmName}" did not report an IPv4 address after ` +
      `${maxAttempts} attempts.`
  );
}

async function resolveOptionalTarball(explicitPath) {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }

  try {
    const stat = await fs.stat(defaultCachedTarballPath);
    if (stat.isFile()) {
      return defaultCachedTarballPath;
    }
  } catch {
    // No cached tarball at /tmp/sbx/sbx.tar.gz; fall back to get.docker.com.
  }

  return undefined;
}

function defaultRunCommand(
  executable,
  args,
  { timeoutMs = 60_000, input } = {}
) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      }
    );

    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  MultipassRemoteHarness,
  createMultipassRemoteHarness,
  parseMultipassInfoJson
};
