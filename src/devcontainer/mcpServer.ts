#!/usr/bin/env node
/**
 * Standalone stdio MCP server entrypoint (`out/devcontainerMcp.js`).
 *
 * Spawned on the Linux sandbox host by `sbx-gateway` when registered via
 * `sbx mcp add`. Exposes `devcontainer_bash` over newline-delimited JSON-RPC
 * on stdin/stdout and exits cleanly on stdin EOF or termination signals.
 */

import {
  DevcontainerMcpServer,
  executeDevcontainerBash,
  parseMcpServerArgs
} from './mcpCore';

function main(): void {
  const config = parseMcpServerArgs(process.argv.slice(2));
  const server = new DevcontainerMcpServer(
    (args, signal) => executeDevcontainerBash(config, args, signal),
    process.stdout
  );

  const shutdown = () => {
    server.cancelAll();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.attach(process.stdin);
}

main();
