'use strict';

// Verifies Step 6's per-sandbox `DevcontainerMcpBridge` staging, idempotent
// registration, and disposal over real OpenSSH against the Multipass VM.

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const {
  createMultipassRemoteHarness
} = require('./fixtures/multipass-remote/harness');

test(
  'Multipass Remote - SSH DevcontainerMcpBridge stages script, registers idempotently, and cleans up',
  { timeout: 180_000 },
  async (t) => {
    const repoRoot = path.resolve(__dirname, '..');
    const pkg = JSON.parse(
      await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')
    );
    const {
      SshSandboxHostTransport
    } = require('../out/sbx/hostTransport');
    const {
      stageDevcontainerMcpScript
    } = require('../out/sbx/remoteAssetStaging');
    const {
      buildSbxMcpAddArgs,
      buildSbxMcpRmArgs,
      getDevcontainerMcpServerName
    } = require('../out/devcontainer/mcpBridge');

    const harness = await createMultipassRemoteHarness();
    const sandboxName = `bridge-${Date.now().toString(36)}`;
    const serverName = getDevcontainerMcpServerName(sandboxName);

    try {
      await harness.verifySshReachable();
      await harness.verifyPrerequisites();

      const transport = new SshSandboxHostTransport({
        sshHost: harness.hostAlias,
        sshArgs: harness.sshArgs
      });

      const localScriptPath = path.join(repoRoot, 'out', 'devcontainerMcp.js');

      // 1. Stage out/devcontainerMcp.js into ~/.tauren/runtime/<version>/.
      const first = await stageDevcontainerMcpScript({
        localScriptPath,
        version: pkg.version,
        hostTransport: transport
      });
      const stat = await transport.stat(first.scriptPath);
      assert.equal(stat.isFile, true, 'Expected staged devcontainerMcp.js in VM');

      // Second call skips upload because sha256 matches.
      const second = await stageDevcontainerMcpScript({
        localScriptPath,
        version: pkg.version,
        hostTransport: transport
      });
      assert.equal(second.staged, false);

      // 2. Register, re-register idempotently, and remove cleanly via sbx mcp.
      const addArgs = buildSbxMcpAddArgs({
        serverName,
        scriptPath: first.scriptPath,
        localFolder: '/tmp/tauren-bridge-test',
        containerWorkspace: '/workspaces/project',
        cacheDirs: ['go'],
        commandTimeoutSeconds: 180
      });

      try {
        await transport.runCommand(
          { executable: 'sbx', args: addArgs },
          { timeoutMs: 30_000 }
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not signed in to docker|try:\s*sbx login/i.test(message)) {
          throw new Error(
            `sbx inside Multipass VM "${harness.vmName}" is not signed in to Docker. ` +
              `Run once to authenticate the kept VM:\n` +
              `  multipass exec ${harness.vmName} -- sudo -u ${harness.username} -H sbx login\n` +
              `  multipass exec ${harness.vmName} -- sudo -u ${harness.username} -H sbx setup ssh`,
            { cause: error }
          );
        }
        throw error;
      }

      // Idempotent re-registration: remove + add succeeds cleanly.
      await transport.runCommand(
        { executable: 'sbx', args: buildSbxMcpRmArgs(serverName) },
        { timeoutMs: 30_000 }
      );
      await transport.runCommand(
        { executable: 'sbx', args: addArgs },
        { timeoutMs: 30_000 }
      );
      await transport.runCommand(
        { executable: 'sbx', args: buildSbxMcpRmArgs(serverName) },
        { timeoutMs: 30_000 }
      );

      t.diagnostic(
        `Verified DevcontainerMcpBridge staging (${first.scriptPath}) and sbx mcp add/rm for ${serverName}`
      );
    } finally {
      await harness.cleanupTestResources({
        mcpRegistrations: [{ name: serverName }]
      });
      await harness.dispose();
    }
  }
);
