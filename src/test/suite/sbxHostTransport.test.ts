import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  formatRemoteHostCommand,
  LocalSandboxHostTransport,
  SshSandboxHostTransport
} from '../../sbx/hostTransport';
import { SandboxLifecycleError } from '../../sbx/process';
import { stageServerMixinKit } from '../../sbx/remoteAssetStaging';
import { SbxSshTransport } from '../../sbx/sshTransport';
import {
  discoverSbxSessionFiles,
  listSbxSessions
} from '../../sessions/piSessionList';
import { parseWorkspaceAuthority } from '../../workspace/workspaceAuthority';

suite('SandboxHostTransport and workspaceAuthority', () => {
  test('parseWorkspaceAuthority classifies local, Remote - SSH, devcontainer, and unsupported URIs', () => {
    const hex = Buffer.from('{"hostPath":"/home/dev/project"}').toString('hex');

    assert.deepStrictEqual(
      parseWorkspaceAuthority(vscode.Uri.file('/Users/dev/project')),
      { kind: 'local' }
    );
    assert.deepStrictEqual(
      parseWorkspaceAuthority(
        vscode.Uri.parse('vscode-remote://ssh-remote+devbox/home/dev/project')
      ),
      { kind: 'ssh', sshHost: 'devbox' }
    );
    assert.deepStrictEqual(
      parseWorkspaceAuthority(
        vscode.Uri.parse(`vscode-remote://dev-container+${hex}/workspaces/project`)
      ),
      { kind: 'local', devContainerHex: hex }
    );
    assert.deepStrictEqual(
      parseWorkspaceAuthority(
        vscode.Uri.parse(
          `vscode-remote://dev-container+${hex}@ssh-remote+devbox/workspaces/project`
        )
      ),
      { kind: 'ssh', sshHost: 'devbox', devContainerHex: hex }
    );

    // Reject unsupported remote authorities and option-like host names.
    assert.strictEqual(
      parseWorkspaceAuthority(
        vscode.Uri.parse('vscode-remote://codespaces+my-space/workspaces/app')
      ).kind,
      'unsupported'
    );
    assert.strictEqual(
      parseWorkspaceAuthority(
        vscode.Uri.parse('vscode-remote://ssh-remote+-oProxyCommand=evil/repo')
      ).kind,
      'unsupported'
    );
  });

  test('formatRemoteHostCommand POSIX-quotes metacharacters and cwd', () => {
    const cmd = formatRemoteHostCommand({
      executable: 'pi-sbx',
      args: ['command', "--arg=a'b", '$HOME', 'space here; rm -rf /'],
      cwd: "/home/dev/my 'repo'"
    });

    assert.strictEqual(
      cmd,
      "cd '/home/dev/my '\\''repo'\\''' && exec 'pi-sbx' 'command' '--arg=a'\\''b' '$HOME' 'space here; rm -rf /'"
    );

    const withPath = formatRemoteHostCommand(
      { executable: 'pi-sbx', args: ['command'] },
      '/home/dev/.local/bin:/usr/bin'
    );
    assert.strictEqual(
      withPath,
      "PATH='/home/dev/.local/bin:/usr/bin'; export PATH; 'pi-sbx' 'command'"
    );
  });

  test('SshSandboxHostTransport probes remote login PATH once and exports it on commands', async () => {
    const commands: string[] = [];
    const transport = new SshSandboxHostTransport({
      sshHost: 'devbox',
      runLocalCommand: async (cmd) => {
        const remoteScript = cmd.args[cmd.args.length - 1] ?? '';
        commands.push(remoteScript);
        if (remoteScript.includes('__TAUREN_PATH_START__')) {
          return {
            stdout:
              'Welcome MOTD\n__TAUREN_PATH_START__/home/dev/.local/bin:/usr/bin:/usr/bin__TAUREN_PATH_END__\n',
            stderr: ''
          };
        }
        return { stdout: 'ok', stderr: '' };
      }
    });

    await transport.runCommand({ executable: 'pi-sbx', args: ['command'] });
    await transport.runCommand({ executable: 'sbx', args: ['ls'] });

    // 1 login-PATH probe + 2 commands (cached on second command).
    assert.strictEqual(commands.length, 3);
    assert.strictEqual(
      commands[1],
      "PATH='/home/dev/.local/bin:/usr/bin'; export PATH; 'pi-sbx' 'command'"
    );
    assert.strictEqual(
      commands[2],
      "PATH='/home/dev/.local/bin:/usr/bin'; export PATH; 'sbx' 'ls'"
    );
  });

  test('SshSandboxHostTransport wraps OpenSSH exit 255 as ssh error and preserves remote command exits', async () => {
    const failWith = (message: string) =>
      new SshSandboxHostTransport({
        sshHost: 'devbox',
        runLocalCommand: async () => {
          throw new SandboxLifecycleError('command', message);
        }
      });

    await assert.rejects(
      failWith('ssh failed (255): Permission denied').runCommand({
        executable: 'true',
        args: []
      }),
      (err: unknown) =>
        err instanceof SandboxLifecycleError &&
        err.kind === 'ssh' &&
        err.message.includes('ssh -o BatchMode=yes devbox true')
    );

    await assert.rejects(
      failWith('ssh failed (1): sbx error').runCommand({
        executable: 'sbx',
        args: ['ls']
      }),
      (err: unknown) =>
        err instanceof SandboxLifecycleError && err.kind === 'command'
    );
  });

  test('SshSandboxHostTransport spawns nested SSH transport and disposes cleanly', async () => {
    await withTempDir(async (tempDir) => {
      const argvLogPath = path.join(tempDir, 'argv.txt');
      const fakeSsh = path.join(tempDir, 'fake-ssh.sh');
      await fs.writeFile(
        fakeSsh,
        [
          '#!/bin/sh',
          `printf '%s\\n' "$@" > ${JSON.stringify(argvLogPath)}`,
          'cat >/dev/null'
        ].join('\n'),
        { mode: 0o755 }
      );

      const hostTransport = new SshSandboxHostTransport({
        sshHost: 'devbox',
        sshExecutable: fakeSsh,
        sshArgs: ['-F', '/tmp/test-ssh-config']
      });

      const transport = await SbxSshTransport.open({
        sandboxName: 'my-proj',
        launch: {
          nodePath: '/usr/bin/node',
          serverPath: '/home/agent/.tauren/server/dist/main.js',
          workspace: '/home/dev/project',
          sessionDirectory: '/home/dev/.tauren/my-proj/sessions'
        },
        hostTransport,
        timeoutMs: 5_000,
        shutdownTimeoutMs: 1_000
      });

      // Wait briefly for the spawned script to record argv before closing stdin.
      for (let i = 0; i < 50; i += 1) {
        try {
          if ((await fs.stat(argvLogPath)).size > 0) break;
        } catch { /* wait */ }
        await new Promise((r) => setTimeout(r, 20));
      }
      await transport.dispose(false);

      const argv = (await fs.readFile(argvLogPath, 'utf8')).trimEnd().split('\n');
      const expectedServerCmd =
        "cd '/home/dev/project' && exec env " +
        "'PI_CODING_AGENT_SESSION_DIR=/home/dev/.tauren/my-proj/sessions' " +
        "'/usr/bin/node' '/home/agent/.tauren/server/dist/main.js'";
      assert.deepStrictEqual(argv, [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        '-F',
        '/tmp/test-ssh-config',
        'devbox',
        formatRemoteHostCommand({
          executable: 'ssh',
          args: [
            '-T',
            '-o',
            'BatchMode=yes',
            '-o',
            'ConnectTimeout=5',
            'my-proj.sbx',
            expectedServerCmd
          ]
        })
      ]);
    });
  });

  test('stageServerMixinKit stages atomically over SSH and skips when manifest matches', async () => {
    await withTempDir(async (tempDir) => {
      const localKit = path.join(tempDir, 'local-kit');
      const remoteHome = path.join(tempDir, 'remote-home');
      await fs.mkdir(localKit, { recursive: true });
      await fs.mkdir(remoteHome, { recursive: true });
      await fs.writeFile(
        path.join(localKit, 'build-manifest.json'),
        JSON.stringify({ extensionVersion: '0.3.3', serverVersion: '0.0.0', piSdkVersion: '0.67.68' })
      );
      await fs.writeFile(path.join(localKit, 'spec.yaml'), 'name: test\n');

      // Local transport is a no-op.
      const localResult = await stageServerMixinKit({
        localKitDirectory: localKit,
        version: '0.3.3',
        hostTransport: new LocalSandboxHostTransport()
      });
      assert.strictEqual(localResult.serverMixinDirectory, localKit);
      assert.strictEqual(localResult.staged, false);

      const sshTransport = new SshSandboxHostTransport({
        sshHost: 'devbox',
        sshExecutable: await createLoopbackFakeSsh(tempDir, remoteHome)
      });

      const first = await stageServerMixinKit({
        localKitDirectory: localKit,
        version: '0.3.3',
        hostTransport: sshTransport
      });
      assert.strictEqual(first.staged, true);
      assert.strictEqual(
        first.serverMixinDirectory,
        path.posix.join(remoteHome, '.tauren', 'runtime', '0.3.3', 'generated-sbx-kit')
      );
      assert.strictEqual(
        await fs.readFile(path.join(first.serverMixinDirectory, 'spec.yaml'), 'utf8'),
        'name: test\n'
      );

      // Matching build-manifest.json skips re-upload.
      const second = await stageServerMixinKit({
        localKitDirectory: localKit,
        version: '0.3.3',
        hostTransport: sshTransport
      });
      assert.strictEqual(second.staged, false);
    });
  });

  test('listSbxSessions, discoverSbxSessionFiles, and rmFile work over SshSandboxHostTransport', async () => {
    await withTempDir(async (tempDir) => {
      const remoteHome = path.join(tempDir, 'home');
      const workspace = path.join(tempDir, 'workspace');
      const sessionStore = path.join(remoteHome, '.tauren', 'proj', 'sessions');
      await fs.mkdir(workspace, { recursive: true });
      await fs.mkdir(sessionStore, { recursive: true });

      const sessionFile = path.join(sessionStore, '2026-01-01T00-00-00Z_s1.jsonl');
      const jsonl = [
        JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: workspace }),
        JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'Hello remote world' } })
      ].join('\n') + '\n';
      await fs.writeFile(sessionFile, jsonl, 'utf8');

      const sshTransport = new SshSandboxHostTransport({
        sshHost: 'devbox',
        sshExecutable: await createLoopbackFakeSsh(tempDir, remoteHome)
      });

      const sessions = await listSbxSessions({
        sbxSessionStore: sessionStore,
        sbxWorkspace: workspace,
        hostTransport: sshTransport
      });
      assert.strictEqual(sessions.length, 1);
      assert.strictEqual(sessions[0].firstMessage, 'Hello remote world');

      const discovery = await discoverSbxSessionFiles({
        sbxSessionStore: sessionStore,
        sbxWorkspace: workspace,
        hostTransport: sshTransport
      });
      assert.deepStrictEqual(discovery.sessionFiles, [sessionFile]);
      const records: unknown[] = [];
      for await (const record of discovery.readRecords(sessionFile)) {
        records.push(record);
      }
      assert.strictEqual(records.length, 2);

      await sshTransport.rmFile(sessionFile);
      const afterDelete = await listSbxSessions({
        sbxSessionStore: sessionStore,
        sbxWorkspace: workspace,
        hostTransport: sshTransport
      });
      assert.strictEqual(afterDelete.length, 0);
    });
  });
});

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tauren-host-transport-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Writes a temporary executable script that mimics `ssh` by running the remote
 * command string locally with `HOME` pointed at `remoteHome`.
 *
 * `SshSandboxHostTransport` always passes the POSIX-quoted remote shell command
 * as the final argument to `ssh`. Forwarding that argument to `sh -c` with
 * inherited stdio exercises the full quoting, stdin streaming, and exit-code
 * handling paths without requiring a real SSH daemon.
 */
async function createLoopbackFakeSsh(dir: string, remoteHome: string): Promise<string> {
  const scriptPath = path.join(dir, 'fake-loopback-ssh.js');
  await fs.writeFile(
    scriptPath,
    [
      `#!${process.execPath}`,
      'const { spawn } = require("node:child_process");',
      // The final argv element is the remote command string produced by
      // SshSandboxHostTransport; earlier elements are ssh flags and the host.
      'const child = spawn("sh", ["-c", process.argv[process.argv.length - 1]], {',
      `  env: { ...process.env, HOME: ${JSON.stringify(remoteHome)} }, stdio: "inherit"`,
      '});',
      'child.on("close", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));'
    ].join('\n'),
    { mode: 0o755 }
  );
  return scriptPath;
}
