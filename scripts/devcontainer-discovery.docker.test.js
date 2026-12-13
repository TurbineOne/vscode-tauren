'use strict';

// Exercises the local devcontainer discovery path against the host's real
// Docker daemon (LocalSandboxHostTransport). Requires `npm run compile` and
// a running local Docker daemon.

const test = require('node:test');
const {
  runRealDockerDiscoverySuite
} = require('./fixtures/devcontainer-discovery/dockerDiscoverySuite');

test(
  'Local Docker devcontainer discovery resolves labeled containers, docker.sock, and ambiguous matches',
  { timeout: 180_000 },
  async (t) => {
    const {
      LocalSandboxHostTransport
    } = require('../out/sbx/hostTransport');

    const hostTransport = new LocalSandboxHostTransport();
    await runRealDockerDiscoverySuite({ hostTransport, t });
  }
);
