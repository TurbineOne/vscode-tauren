'use strict';

// Exercises `out/devcontainerMcp.js` staged onto the Multipass Remote - SSH VM
// against real privileged `bubblewrap` containers and `sbx mcp add/rm`.

const path = require('node:path');
const test = require('node:test');
const {
  createMultipassRemoteHarness
} = require('./fixtures/multipass-remote/harness');
const {
  runRealDockerMcpBwrapSuite
} = require('./fixtures/devcontainer-mcp/mcpBwrapSuite');

test(
  'Multipass Remote - SSH devcontainer_bash MCP enforces bwrap isolation and registers with sbx mcp',
  { timeout: 360_000 },
  async (t) => {
    const {
      SshSandboxHostTransport
    } = require('../out/sbx/hostTransport');

    const localMcpScriptPath = path.resolve(
      __dirname,
      '..',
      'out',
      'devcontainerMcp.js'
    );
    const harness = await createMultipassRemoteHarness();
    const mcpServerName = `tauren-dc-test-${Date.now().toString(36)}`;

    try {
      await harness.verifySshReachable();
      await harness.verifyPrerequisites();

      const hostTransport = new SshSandboxHostTransport({
        sshHost: harness.hostAlias,
        sshArgs: harness.sshArgs
      });

      await runRealDockerMcpBwrapSuite({
        hostTransport,
        localMcpScriptPath,
        t
      });

      // Verify `sbx mcp add` / `sbx mcp rm` over SSH with the staged server command.
      try {
        await hostTransport.runCommand(
          {
            executable: 'sbx',
            args: [
              'mcp',
              'add',
              mcpServerName,
              '--command',
              'node',
              '--args',
              '/tmp/devcontainerMcp.js',
              '--args',
              '--local-folder',
              '--args',
              '/tmp/project'
            ]
          },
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
      await hostTransport.runCommand(
        { executable: 'sbx', args: ['mcp', 'rm', '--force', mcpServerName] },
        { timeoutMs: 30_000 }
      );
    } finally {
      await harness.cleanupTestResources({
        mcpRegistrations: [{ name: mcpServerName }]
      });
      await harness.dispose();
    }
  }
);
