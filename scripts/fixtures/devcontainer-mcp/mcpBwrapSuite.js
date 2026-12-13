'use strict';

/**
 * Shared real-Docker + real-`bubblewrap` integration test suite for
 * `out/devcontainerMcp.js` (`devcontainer_bash` stdio MCP server).
 *
 * Runs against any `SandboxHostTransport` (local Docker or Multipass Remote - SSH)
 * to verify:
 *   1. `devcontainer_bash` executes workspace commands as `remoteUser` and writes
 *      to the workspace and configured `cacheDirs`.
 *   2. Reading `$HOME/.ssh/id_secret`, accessing `/var/run/docker.sock`, and
 *      running `sudo` all fail inside `bwrap`.
 *   3. Containers without `bwrap` fail closed with an actionable error.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const BWRAP_TEST_IMAGE = 'tauren-test-bwrap-dc:1';
const NO_BWRAP_IMAGE = 'alpine:3';

const BWRAP_DOCKERFILE = [
  'FROM ubuntu:24.04',
  'RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bubblewrap sudo bash ca-certificates && rm -rf /var/lib/apt/lists/*',
  'RUN (id -u ubuntu >/dev/null 2>&1 && userdel -r ubuntu || true) && useradd -m -u 1000 -s /bin/bash devuser && echo "devuser ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/devuser && chmod 0440 /etc/sudoers.d/devuser',
  'WORKDIR /workspaces'
].join('\n') + '\n';

/**
 * Opens an MCP JSON-RPC stdio client against `node <mcpScriptPath> ...` either
 * locally or over SSH (matching `hostTransport`).
 */
function openMcpClient({ hostTransport, mcpScriptPath, mcpArgs }) {
  const { formatRemoteHostCommand } = require('../../../out/sbx/hostTransport');

  let child;
  if (hostTransport.kind === 'ssh') {
    const remoteCmd = formatRemoteHostCommand({
      executable: 'node',
      args: [mcpScriptPath, ...mcpArgs]
    });
    const sshArgs = [
      '-T',
      '-o',
      'BatchMode=yes',
      ...(hostTransport.sshArgs || []),
      hostTransport.sshHost,
      remoteCmd
    ];
    child = spawn('ssh', sshArgs, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } else {
    child = spawn(process.execPath, [mcpScriptPath, ...mcpArgs], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }

  let nextId = 1;
  let buf = '';
  let stderr = '';
  const pending = new Map();

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver.resolve(msg);
          }
        } catch {
          // Ignore non-JSON lines if any.
        }
      }
      idx = buf.indexOf('\n');
    }
  });

  child.on('exit', (code) => {
    for (const { reject } of pending.values()) {
      reject(
        new Error(
          `MCP server exited unexpectedly (code=${code}). stderr=${stderr.trim()}`
        )
      );
    }
    pending.clear();
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method}. stderr=${stderr}`));
      }, 30_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
      );
    });

  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      // Ignore.
    }
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        resolve();
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  };

  return { request, close };
}

/**
 * Stages `out/devcontainerMcp.js` onto the host (no-op for local transport).
 */
async function stageMcpScript(localScriptPath, hostTransport, runId) {
  if (hostTransport.kind === 'local') {
    return localScriptPath;
  }

  const home = await hostTransport.getHomeDirectory();
  const remoteDir = path.posix.join(home, '.tauren-test-mcp', runId);
  const remoteScript = path.posix.join(remoteDir, 'devcontainerMcp.js');
  await hostTransport.mkdir(remoteDir);
  const content = await fs.readFile(localScriptPath);
  await hostTransport.runCommandWithStdin(
    {
      executable: 'sh',
      args: ['-c', `cat > "$1" && chmod 755 "$1"`, 'sh', remoteScript]
    },
    content,
    { timeoutMs: 30_000 }
  );
  return remoteScript;
}

async function ensureBwrapTestImage(hostTransport, buildDir) {
  const hasImage = await hostTransport
    .runCommand(
      { executable: 'docker', args: ['image', 'inspect', BWRAP_TEST_IMAGE] },
      { timeoutMs: 15_000 }
    )
    .then(() => true)
    .catch(() => false);

  if (hasImage) {
    return;
  }

  await hostTransport.mkdir(buildDir);
  await hostTransport.runCommandWithStdin(
    {
      executable: 'sh',
      args: ['-c', 'cat > "$1"', 'sh', path.posix.join(buildDir, 'Dockerfile')]
    },
    Buffer.from(BWRAP_DOCKERFILE, 'utf8'),
    { timeoutMs: 15_000 }
  );
  await hostTransport.runCommand(
    {
      executable: 'docker',
      args: ['build', '-t', BWRAP_TEST_IMAGE, buildDir]
    },
    { timeoutMs: 240_000 }
  );
}

/**
 * Runs the full real-Docker + `bwrap` MCP integration test suite.
 */
async function runRealDockerMcpBwrapSuite({ hostTransport, localMcpScriptPath, t }) {
  const runId = `tauren-mcp-${Date.now().toString(36)}`;
  const homeDir = await hostTransport.getHomeDirectory();
  const baseDir = path.posix.join(homeDir, '.tauren-test-mcp', runId);
  const workspaceDir = path.posix.join(baseDir, 'workspace');
  const fakeHomeDir = path.posix.join(baseDir, 'fake-home');
  const noBwrapDir = path.posix.join(baseDir, 'nobwrap');
  const buildDir = path.posix.join(baseDir, 'image-build');
  const createdContainers = [];

  try {
    await ensureBwrapTestImage(hostTransport, buildDir);

    await hostTransport.runCommand(
      { executable: 'docker', args: ['image', 'inspect', NO_BWRAP_IMAGE] },
      { timeoutMs: 15_000 }
    ).catch(async () => {
      await hostTransport.runCommand(
        { executable: 'docker', args: ['pull', NO_BWRAP_IMAGE] },
        { timeoutMs: 120_000 }
      );
    });

    // Prepare host workspace, fake $HOME with secret + cache dir, and no-bwrap workspace.
    await hostTransport.mkdir(workspaceDir);
    await hostTransport.mkdir(path.posix.join(fakeHomeDir, '.ssh'));
    await hostTransport.mkdir(path.posix.join(fakeHomeDir, 'go'));
    await hostTransport.mkdir(noBwrapDir);
    await hostTransport.runCommand(
      {
        executable: 'sh',
        args: [
          '-c',
          'printf "TOP_SECRET_KEY\\n" > "$1" && chmod 777 "$2" "$3" "$4"',
          'sh',
          path.posix.join(fakeHomeDir, '.ssh', 'id_secret'),
          workspaceDir,
          path.posix.join(fakeHomeDir, 'go'),
          noBwrapDir
        ]
      },
      { timeoutMs: 15_000 }
    );

    const mcpScriptPath = await stageMcpScript(
      localMcpScriptPath,
      hostTransport,
      runId
    );

    // 1. Start privileged devcontainer with bwrap, bind-mounted $HOME, and docker.sock.
    const bwrapContainerName = `${runId}-bwrap`;
    await hostTransport.runCommand(
      {
        executable: 'docker',
        args: [
          'run',
          '-d',
          '--privileged',
          '--name',
          bwrapContainerName,
          '--label',
          `devcontainer.local_folder=${workspaceDir}`,
          '--label',
          'devcontainer.metadata=[{"remoteUser":"devuser"}]',
          '-v',
          `${workspaceDir}:/workspaces/proj`,
          '-v',
          `${fakeHomeDir}:/home/devuser`,
          '-v',
          '/var/run/docker.sock:/var/run/docker.sock',
          BWRAP_TEST_IMAGE,
          'sleep',
          '180'
        ]
      },
      { timeoutMs: 60_000 }
    );
    createdContainers.push(bwrapContainerName);

    // 2. Start container without bwrap to verify fail-closed behavior.
    const noBwrapContainerName = `${runId}-nobwrap`;
    await hostTransport.runCommand(
      {
        executable: 'docker',
        args: [
          'run',
          '-d',
          '--name',
          noBwrapContainerName,
          '--label',
          `devcontainer.local_folder=${noBwrapDir}`,
          '-v',
          `${noBwrapDir}:/workspaces/nobwrap`,
          NO_BWRAP_IMAGE,
          'sleep',
          '180'
        ]
      },
      { timeoutMs: 60_000 }
    );
    createdContainers.push(noBwrapContainerName);

    // Connect MCP client to the privileged bwrap devcontainer.
    const client = openMcpClient({
      hostTransport,
      mcpScriptPath,
      mcpArgs: [
        '--local-folder',
        workspaceDir,
        '--cache-dir',
        'go',
        '--timeout-seconds',
        '30'
      ]
    });

    try {
      const init = await client.request('initialize', {
        protocolVersion: '2024-11-05'
      });
      assert.equal(init.result.serverInfo.name, 'tauren-devcontainer-mcp');

      const list = await client.request('tools/list');
      assert.equal(list.result.tools.length, 1);
      assert.equal(list.result.tools[0].name, 'devcontainer_bash');

      // (a) Executes as devuser in /workspaces/proj and writes to workspace.
      const wsCall = await client.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: {
          command: 'id -un && pwd && printf "workspace-ok" > ws-out.txt'
        }
      });
      assert.equal(wsCall.result.isError, false, wsCall.result.content[0].text);
      assert(wsCall.result.content[0].text.includes('devuser'));
      assert(wsCall.result.content[0].text.includes('/workspaces/proj'));
      const hostWsOut = await hostTransport.readFile(
        path.posix.join(workspaceDir, 'ws-out.txt')
      );
      assert.equal(hostWsOut.toString('utf8'), 'workspace-ok');

      // (b) Writes to configured cacheDirs (`go`) and persists on host.
      const cacheCall = await client.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: {
          command: 'printf "cache-ok" > "$HOME/go/cache.txt"'
        }
      });
      assert.equal(cacheCall.result.isError, false, cacheCall.result.content[0].text);
      const hostCacheOut = await hostTransport.readFile(
        path.posix.join(fakeHomeDir, 'go', 'cache.txt')
      );
      assert.equal(hostCacheOut.toString('utf8'), 'cache-ok');

      // (c) Reading $HOME/.ssh/id_secret MUST fail inside bwrap.
      const sshSecretCall = await client.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: { command: 'cat "$HOME/.ssh/id_secret"' }
      });
      assert.equal(sshSecretCall.result.isError, true);
      assert(!sshSecretCall.result.content[0].text.includes('TOP_SECRET_KEY'));

      // (d) /var/run/docker.sock MUST be masked (not a socket).
      const dockerSockCall = await client.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: { command: 'test -S /var/run/docker.sock' }
      });
      assert.equal(dockerSockCall.result.isError, true);

      // (e) sudo MUST fail inside bwrap (--cap-drop ALL / no-new-privs).
      const sudoCall = await client.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: { command: 'sudo -n id' }
      });
      assert.equal(sudoCall.result.isError, true);
    } finally {
      await client.close();
    }

    // (f) Fail-closed against container without bwrap.
    const noBwrapClient = openMcpClient({
      hostTransport,
      mcpScriptPath,
      mcpArgs: ['--local-folder', noBwrapDir, '--timeout-seconds', '30']
    });
    try {
      await noBwrapClient.request('initialize', {
        protocolVersion: '2024-11-05'
      });
      const failCall = await noBwrapClient.request('tools/call', {
        name: 'devcontainer_bash',
        arguments: { command: 'echo should-not-run' }
      });
      assert.equal(failCall.result.isError, true);
      assert(
        /bubblewrap|bwrap/i.test(failCall.result.content[0].text),
        `Expected actionable bubblewrap error, got: ${failCall.result.content[0].text}`
      );
    } finally {
      await noBwrapClient.close();
    }

    t.diagnostic(
      `Verified real-Docker + bwrap MCP isolation (${hostTransport.kind}): ` +
        `devuser ok, cacheDir ok, $HOME/.ssh blocked, docker.sock masked, sudo blocked, missing-bwrap fail-closed`
    );

    return { mcpScriptPath, workspaceDir };
  } finally {
    if (createdContainers.length > 0) {
      await hostTransport
        .runCommand(
          { executable: 'docker', args: ['rm', '-f', ...createdContainers] },
          { timeoutMs: 30_000 }
        )
        .catch(() => undefined);
    }
    await hostTransport
      .runCommand(
        { executable: 'rm', args: ['-rf', baseDir] },
        { timeoutMs: 15_000 }
      )
      .catch(() => undefined);
  }
}

module.exports = {
  runRealDockerMcpBwrapSuite
};
