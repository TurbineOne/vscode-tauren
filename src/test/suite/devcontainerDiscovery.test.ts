import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  assertSupportedRemoteEnvironment,
  decodeDevContainerAuthorityHex,
  DevcontainerDiscoveryError,
  discoverDevcontainer,
  isDevcontainerRemoteName,
  RemoteName
} from '../../devcontainer/discovery';
import { LocalSandboxHostTransport } from '../../sbx/hostTransport';

suite('Devcontainer discovery (non-Docker unit checks)', () => {
  test('package.json declares extensionKind: ["ui"]', async () => {
    const pkgPath = path.resolve(__dirname, '../../../package.json');
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as {
      extensionKind?: unknown;
    };
    assert.deepStrictEqual(pkg.extensionKind, ['ui']);
  });

  test('decodeDevContainerAuthorityHex decodes JSON and plain-path payloads', () => {
    const jsonPayload = JSON.stringify({
      hostPath: '/home/dev/project',
      configFile: { path: '/home/dev/project/.devcontainer/devcontainer.json' }
    });
    assert.deepStrictEqual(
      decodeDevContainerAuthorityHex(Buffer.from(jsonPayload).toString('hex')),
      {
        hostPath: '/home/dev/project',
        configFile: '/home/dev/project/.devcontainer/devcontainer.json',
        raw: jsonPayload
      }
    );

    const attachedPayload = JSON.stringify({ containerName: '/my_dev_box' });
    assert.deepStrictEqual(
      decodeDevContainerAuthorityHex(
        Buffer.from(attachedPayload).toString('hex')
      ),
      {
        containerName: 'my_dev_box',
        raw: attachedPayload
      }
    );

    const plainPath = '/Users/dev/project';
    assert.deepStrictEqual(
      decodeDevContainerAuthorityHex(Buffer.from(plainPath).toString('hex')),
      {
        hostPath: plainPath,
        raw: plainPath
      }
    );

    assert.strictEqual(decodeDevContainerAuthorityHex(''), undefined);
    assert.strictEqual(decodeDevContainerAuthorityHex('abc'), undefined);
    assert.strictEqual(decodeDevContainerAuthorityHex('zzzz'), undefined);
  });

  test('assertSupportedRemoteEnvironment accepts the 4 supported topologies and rejects unsupported remotes', () => {
    const hex = Buffer.from('{"hostPath":"/home/dev/project"}').toString('hex');

    assert.strictEqual(RemoteName.fromString(undefined), RemoteName.Local);
    assert.strictEqual(RemoteName.fromString('ssh-remote'), RemoteName.SshRemote);
    assert.strictEqual(RemoteName.fromString('dev-container'), RemoteName.DevContainer);
    assert.strictEqual(RemoteName.fromString('attached-container'), RemoteName.AttachedContainer);
    assert.strictEqual(RemoteName.fromString('codespaces'), RemoteName.Unknown);

    assert.deepStrictEqual(
      assertSupportedRemoteEnvironment(
        vscode.Uri.file('/Users/dev/project'),
        RemoteName.Local
      ),
      { kind: 'local' }
    );
    assert.deepStrictEqual(
      assertSupportedRemoteEnvironment(
        vscode.Uri.parse('vscode-remote://ssh-remote+devbox/home/dev/project'),
        RemoteName.SshRemote
      ),
      { kind: 'ssh', sshHost: 'devbox' }
    );
    assert.deepStrictEqual(
      assertSupportedRemoteEnvironment(
        vscode.Uri.parse(`vscode-remote://dev-container+${hex}/workspaces/project`),
        RemoteName.DevContainer
      ),
      { kind: 'local', devContainerHex: hex }
    );
    assert.deepStrictEqual(
      assertSupportedRemoteEnvironment(
        vscode.Uri.parse(
          `vscode-remote://dev-container+${hex}@ssh-remote+devbox/workspaces/project`
        ),
        RemoteName.DevContainer
      ),
      { kind: 'ssh', sshHost: 'devbox', devContainerHex: hex }
    );

    assert.strictEqual(isDevcontainerRemoteName(RemoteName.DevContainer), true);
    assert.strictEqual(isDevcontainerRemoteName(RemoteName.AttachedContainer), true);
    assert.strictEqual(isDevcontainerRemoteName(RemoteName.SshRemote), false);

    assert.throws(
      () =>
        assertSupportedRemoteEnvironment(
          vscode.Uri.parse('vscode-remote://codespaces+my-space/workspaces/app'),
          RemoteName.fromString('codespaces')
        ),
      (err: unknown) =>
        err instanceof DevcontainerDiscoveryError &&
        err.kind === 'unsupported-remote'
    );

    assert.throws(
      () =>
        assertSupportedRemoteEnvironment(
          vscode.Uri.parse('vscode-remote://tunnel+my-box/home/dev/app'),
          RemoteName.fromString('tunnel')
        ),
      (err: unknown) =>
        err instanceof DevcontainerDiscoveryError &&
        err.kind === 'unsupported-remote'
    );
  });

  test('discoverDevcontainer returns undefined for non-devcontainer workspaces without calling Docker', async () => {
    const failTransport = new LocalSandboxHostTransport({
      runCommand: async () => {
        throw new Error('docker should not be called');
      }
    });

    assert.strictEqual(
      await discoverDevcontainer({
        workspaceUri: vscode.Uri.file('/Users/dev/project'),
        remoteName: RemoteName.Local,
        hostTransport: failTransport
      }),
      undefined
    );

    assert.strictEqual(
      await discoverDevcontainer({
        workspaceUri: vscode.Uri.parse(
          'vscode-remote://ssh-remote+devbox/home/dev/project'
        ),
        remoteName: RemoteName.SshRemote,
        hostTransport: failTransport
      }),
      undefined
    );
  });
});
