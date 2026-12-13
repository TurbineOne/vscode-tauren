'use strict';

/**
 * Bundles `src/devcontainer/mcpServer.ts` into a single self-contained Node.js
 * executable (`out/devcontainerMcp.js`) so it can be staged directly onto a
 * Remote - SSH Linux host without copying `node_modules` or `out/`.
 */

const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const repoRoot = path.resolve(__dirname, '..');
const entryPoint = path.join(repoRoot, 'src', 'devcontainer', 'mcpServer.ts');
const outFile = path.join(repoRoot, 'out', 'devcontainerMcp.js');

async function build() {
  await esbuild.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    logLevel: 'silent'
  });
  fs.chmodSync(outFile, 0o755);
}

build().catch((error) => {
  console.error(error);
  process.exit(1);
});
