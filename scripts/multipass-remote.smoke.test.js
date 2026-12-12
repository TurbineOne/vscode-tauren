/**
 * Opt-in Multipass Remote - SSH harness smoke test (Step 2 test gate).
 *
 * Launches (or reuses) the shared Multipass Ubuntu VM, connects over
 * non-interactive OpenSSH using a temporary `-F <temp-ssh-config>` file
 * without modifying `~/.ssh/config`, and verifies Docker and `sbx` are
 * reachable inside the VM.
 *
 * Optional environment variables (none are required):
 * - `TAUREN_MULTIPASS_VM`: override the shared VM name (default `tauren-remote-test`).
 * - `TAUREN_MULTIPASS_KEEP_VM=1`: keep the VM running after the suite finishes.
 *
 * On a fresh VM, `cloud-init` installs Docker and `sbx` via
 * `curl -fsSL https://get.docker.com | SBX=1 sh`. On a reused VM missing `sbx`,
 * the harness uses `/tmp/sbx/sbx.tar.gz` if present or falls back to
 * `curl -fsSL https://get.docker.com | sudo SBX=1 sh`.
 */
'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const {
  createMultipassRemoteHarness
} = require('./fixtures/multipass-remote/harness');

const execFileAsync = promisify(execFile);

test(
  'Multipass Remote - SSH harness reaches VM over OpenSSH and verifies Docker and sbx',
  { timeout: 900_000 },
  async (t) => {
    const multipass = process.env.MULTIPASS_PATH || 'multipass';
    const ssh = process.env.SSH_PATH || 'ssh';

    try {
      await execFileAsync(multipass, ['version'], { timeout: 10_000 });
      await execFileAsync(ssh, ['-V'], { timeout: 10_000 });
    } catch (error) {
      throw new Error(
        'Multipass Remote - SSH tests require multipass and OpenSSH on the host.',
        { cause: error }
      );
    }

    const harness = await createMultipassRemoteHarness({
      multipassPath: multipass,
      sshPath: ssh
    });

    try {
      t.diagnostic(
        `Multipass VM "${harness.vmName}" (${harness.reused ? 'reused' : 'launched'}) ` +
          `at ${harness.ipv4}, SSH config: ${harness.sshConfigPath}`
      );

      await harness.verifySshReachable();
      const { dockerVersion, sbxVersion } = await harness.verifyPrerequisites();
      assert(dockerVersion.length > 0, 'Expected non-empty Docker version');
      assert(sbxVersion.length > 0, 'Expected non-empty sbx version');

      t.diagnostic(`VM prerequisites ok: docker=${dockerVersion}, sbx=${sbxVersion}`);

      // Verify per-test cleanup helper executes cleanly over OpenSSH.
      await harness.cleanupTestResources({
        containerPrefix: 'tauren-smoke-nonexistent-',
        sandboxPrefix: 'tauren-smoke-nonexistent-'
      });
    } finally {
      await harness.dispose();
    }
  }
);
