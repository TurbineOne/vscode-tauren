'use strict';

// Exercises `out/devcontainerMcp.js` against real local Docker containers with
// real `bubblewrap` isolation (LocalSandboxHostTransport).

const path = require('node:path');
const test = require('node:test');
const {
  runRealDockerMcpBwrapSuite
} = require('./fixtures/devcontainer-mcp/mcpBwrapSuite');

test(
  'Local Docker devcontainer_bash MCP enforces bwrap isolation and fails closed without bwrap',
  { timeout: 300_000 },
  async (t) => {
    const {
      LocalSandboxHostTransport
    } = require('../out/sbx/hostTransport');

    const localMcpScriptPath = path.resolve(
      __dirname,
      '..',
      'out',
      'devcontainerMcp.js'
    );
    const hostTransport = new LocalSandboxHostTransport();
    await runRealDockerMcpBwrapSuite({
      hostTransport,
      localMcpScriptPath,
      t
    });
  }
);
