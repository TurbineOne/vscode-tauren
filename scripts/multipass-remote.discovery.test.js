'use strict';

// Exercises the Remote - SSH + devcontainer discovery path over real OpenSSH
// against the Multipass VM's Docker daemon (SshSandboxHostTransport).

const test = require('node:test');
const {
  createMultipassRemoteHarness
} = require('./fixtures/multipass-remote/harness');
const {
  runRealDockerDiscoverySuite
} = require('./fixtures/devcontainer-discovery/dockerDiscoverySuite');

test(
  'Multipass Remote - SSH devcontainer discovery resolves labeled containers over SSH',
  { timeout: 300_000 },
  async (t) => {
    const {
      SshSandboxHostTransport
    } = require('../out/sbx/hostTransport');

    const harness = await createMultipassRemoteHarness();
    try {
      await harness.verifySshReachable();
      await harness.verifyPrerequisites();

      const hostTransport = new SshSandboxHostTransport({
        sshHost: harness.hostAlias,
        sshArgs: harness.sshArgs
      });

      await runRealDockerDiscoverySuite({
        hostTransport,
        sshHost: harness.hostAlias,
        t
      });
    } finally {
      await harness.dispose();
    }
  }
);
