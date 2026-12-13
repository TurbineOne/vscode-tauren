import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DevcontainerInfo } from '../../devcontainer/discovery';
import {
  buildSbxMcpAddArgs,
  buildSbxMcpLoadArgs,
  buildSbxMcpRmArgs,
  buildSbxMcpUnloadArgs,
  DevcontainerMcpBridge,
  getDevcontainerMcpServerName
} from '../../devcontainer/mcpBridge';
import {
  LocalSandboxHostTransport,
  SshSandboxHostTransport
} from '../../sbx/hostTransport';
import type { HostCommand } from '../../sbx/process';
import { stageDevcontainerMcpScript } from '../../sbx/remoteAssetStaging';

const sampleDevcontainer: DevcontainerInfo = {
  containerId: 'abc123def456',
  containerName: 'my_dev_container',
  localFolder: '/home/dev/project',
  containerWorkspace: '/workspaces/project',
  remoteUser: 'devuser',
  hasDockerSock: true
};

suite('DevcontainerMcpBridge', () => {
  test('composes deterministic server name and sbx mcp commands', () => {
    const name = getDevcontainerMcpServerName('my-proj');
    assert.strictEqual(name, 'tauren-dc-my-proj');

    assert.deepStrictEqual(
      buildSbxMcpAddArgs({
        serverName: name,
        scriptPath: '/home/dev/.tauren/runtime/0.3.3/devcontainerMcp.js',
        localFolder: '/home/dev/project',
        containerWorkspace: '/workspaces/project',
        containerName: 'my_dev_container',
        cacheDirs: ['go', '.npm'],
        commandTimeoutSeconds: 180
      }),
      [
        'mcp',
        'add',
        'tauren-dc-my-proj',
        '--command',
        'node',
        '--args',
        '/home/dev/.tauren/runtime/0.3.3/devcontainerMcp.js',
        '--args',
        '--local-folder',
        '--args',
        '/home/dev/project',
        '--args',
        '--container-workspace',
        '--args',
        '/workspaces/project',
        '--args',
        '--container-name',
        '--args',
        'my_dev_container',
        '--args',
        '--cache-dir',
        '--args',
        'go',
        '--args',
        '--cache-dir',
        '--args',
        '.npm',
        '--args',
        '--timeout-seconds',
        '--args',
        '180'
      ]
    );

    assert.deepStrictEqual(buildSbxMcpLoadArgs(name, 'my-proj'), [
      'mcp',
      'load',
      'tauren-dc-my-proj',
      '--sandbox',
      'my-proj'
    ]);
    assert.deepStrictEqual(buildSbxMcpUnloadArgs(name, 'my-proj'), [
      'mcp',
      'unload',
      'tauren-dc-my-proj',
      '--sandbox',
      'my-proj'
    ]);
    assert.deepStrictEqual(buildSbxMcpRmArgs(name), [
      'mcp',
      'rm',
      '--force',
      'tauren-dc-my-proj'
    ]);
  });

  test('opt-out (enabled: false) runs zero sbx mcp commands', async () => {
    const calls: HostCommand[] = [];
    const transport = new LocalSandboxHostTransport({
      runCommand: async (cmd) => {
        calls.push(cmd);
        return { stdout: '', stderr: '' };
      }
    });

    const bridge = new DevcontainerMcpBridge({
      sandboxName: 'my-proj',
      extensionDirectory: '/ext',
      extensionVersion: '0.3.3',
      devcontainer: sampleDevcontainer,
      hostTransport: transport,
      enabled: false,
      cacheDirs: ['go'],
      commandTimeoutSeconds: 300
    });

    const result = await bridge.attach();
    assert.strictEqual(result.attached, false);
    assert.strictEqual(bridge.isAttached(), false);
    assert.strictEqual(calls.length, 0);

    await bridge.dispose();
    assert.strictEqual(calls.length, 0);
  });

  test('attaches idempotently (cleans stale entry first) and cleans up once on dispose', async () => {
    const calls: string[][] = [];
    const transport = new LocalSandboxHostTransport({
      runCommand: async (cmd) => {
        calls.push([cmd.executable, ...cmd.args]);
        // Simulate stale-cleanup unload/rm failing on first run (no prior entry).
        if (calls.length <= 2) {
          throw new Error('not found');
        }
        return { stdout: '', stderr: '' };
      }
    });

    const bridge = new DevcontainerMcpBridge({
      sandboxName: 'my-proj',
      extensionDirectory: '/ext',
      extensionVersion: '0.3.3',
      devcontainer: sampleDevcontainer,
      hostTransport: transport,
      enabled: true,
      cacheDirs: ['go'],
      commandTimeoutSeconds: 300
    });

    const result = await bridge.attach();
    assert.strictEqual(result.attached, true);
    assert.strictEqual(result.staged, false);
    assert.strictEqual(result.scriptPath, path.join('/ext', 'out', 'devcontainerMcp.js'));
    assert.strictEqual(bridge.isAttached(), true);

    // Best-effort unload + rm, then add + load.
    assert.deepStrictEqual(calls.map((c) => c.slice(0, 3)), [
      ['sbx', 'mcp', 'unload'],
      ['sbx', 'mcp', 'rm'],
      ['sbx', 'mcp', 'add'],
      ['sbx', 'mcp', 'load']
    ]);

    await bridge.dispose();
    assert.strictEqual(bridge.isAttached(), false);
    // Double-dispose is a no-op.
    await bridge.dispose();

    assert.deepStrictEqual(calls.slice(4).map((c) => c.slice(0, 3)), [
      ['sbx', 'mcp', 'unload'],
      ['sbx', 'mcp', 'rm']
    ]);
  });

  test('rolls back sbx mcp add if sbx mcp load fails', async () => {
    const calls: string[][] = [];
    const transport = new LocalSandboxHostTransport({
      runCommand: async (cmd) => {
        calls.push([cmd.executable, ...cmd.args]);
        if (cmd.args[1] === 'load') {
          throw new Error('sandbox not running');
        }
        return { stdout: '', stderr: '' };
      }
    });

    const bridge = new DevcontainerMcpBridge({
      sandboxName: 'my-proj',
      extensionDirectory: '/ext',
      extensionVersion: '0.3.3',
      devcontainer: sampleDevcontainer,
      hostTransport: transport,
      enabled: true,
      cacheDirs: [],
      commandTimeoutSeconds: 300
    });

    await assert.rejects(bridge.attach(), /sandbox not running/);
    assert.strictEqual(bridge.isAttached(), false);
    assert.deepStrictEqual(calls.slice(-2).map((c) => c.slice(0, 3)), [
      ['sbx', 'mcp', 'unload'],
      ['sbx', 'mcp', 'rm']
    ]);
  });

  test('stageDevcontainerMcpScript stages atomically over SSH and skips when sha256 matches', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tauren-stage-mcp-'));
    try {
      const localScript = path.join(tempDir, 'devcontainerMcp.js');
      const remoteHome = path.join(tempDir, 'remote-home');
      await fs.mkdir(remoteHome, { recursive: true });
      await fs.writeFile(localScript, '#!/usr/bin/env node\nconsole.log("ok");\n');

      const fakeSsh = path.join(tempDir, 'fake-ssh.js');
      await fs.writeFile(
        fakeSsh,
        [
          `#!${process.execPath}`,
          'const { spawn } = require("node:child_process");',
          'const child = spawn("sh", ["-c", process.argv[process.argv.length - 1]], {',
          `  env: { ...process.env, HOME: ${JSON.stringify(remoteHome)} }, stdio: "inherit"`,
          '});',
          'child.on("close", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));'
        ].join('\n'),
        { mode: 0o755 }
      );

      const sshTransport = new SshSandboxHostTransport({
        sshHost: 'devbox',
        sshExecutable: fakeSsh
      });

      const first = await stageDevcontainerMcpScript({
        localScriptPath: localScript,
        version: '0.3.3',
        hostTransport: sshTransport
      });
      assert.strictEqual(first.staged, true);
      assert.strictEqual(
        first.scriptPath,
        path.posix.join(remoteHome, '.tauren', 'runtime', '0.3.3', 'devcontainerMcp.js')
      );

      const second = await stageDevcontainerMcpScript({
        localScriptPath: localScript,
        version: '0.3.3',
        hostTransport: sshTransport
      });
      assert.strictEqual(second.staged, false);
      assert.strictEqual(second.scriptPath, first.scriptPath);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
