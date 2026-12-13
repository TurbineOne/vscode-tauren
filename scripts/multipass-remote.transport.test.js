/**
 * Opt-in Multipass Remote - SSH integration test for Step 3:
 * SandboxHostTransport, remote asset staging, SBX lifecycle commands over SSH,
 * and remote session listing/discovery/deletion inside the shared Multipass VM.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const {
  createMultipassRemoteHarness
} = require('./fixtures/multipass-remote/harness');

const repoRoot = path.resolve(__dirname, '..');

test(
  'Multipass Remote - SSH transport stages kit, runs sbx commands, and manages remote sessions',
  { timeout: 900_000 },
  async (t) => {
    const {
      SshSandboxHostTransport
    } = require('../out/sbx/hostTransport');
    const { SbxControl } = require('../out/sbx/sbxControl');
    const {
      stageServerMixinKit
    } = require('../out/sbx/remoteAssetStaging');
    const {
      discoverSbxSessionFiles,
      listSbxSessions
    } = require('../out/sessions/piSessionList');

    const harness = await createMultipassRemoteHarness();
    const runId = `mp-${Date.now().toString(36)}`;
    let remoteTempRoot;

    try {
      await harness.verifySshReachable();
      await harness.verifyPrerequisites();

      const transport = new SshSandboxHostTransport({
        sshHost: harness.hostAlias,
        sshArgs: harness.sshArgs
      });

      const remoteHome = await transport.getHomeDirectory();
      assert(remoteHome.startsWith('/'), `Expected POSIX home, got ${remoteHome}`);

      // 1. Stage resources/generated-sbx-kit into ~/.tauren/runtime/<version>/.
      const localKitDir = path.join(repoRoot, 'resources', 'generated-sbx-kit');
      const manifest = JSON.parse(
        await fs.readFile(path.join(localKitDir, 'build-manifest.json'), 'utf8')
      );
      const firstStage = await stageServerMixinKit({
        localKitDirectory: localKitDir,
        version: manifest.extensionVersion,
        hostTransport: transport
      });
      assert.equal(
        firstStage.serverMixinDirectory,
        path.posix.join(
          remoteHome,
          '.tauren',
          'runtime',
          manifest.extensionVersion,
          'generated-sbx-kit'
        )
      );
      const remoteKitStat = await transport.stat(
        firstStage.serverMixinDirectory
      );
      assert.equal(
        remoteKitStat.isDirectory,
        true,
        'Expected staged generated-sbx-kit directory in VM'
      );
      const remoteManifest = await transport.readFile(
        path.posix.join(firstStage.serverMixinDirectory, 'build-manifest.json')
      );
      assert(
        remoteManifest.length > 0,
        'Expected staged build-manifest.json in VM'
      );
      const remoteSpec = await transport.readFile(
        path.posix.join(firstStage.serverMixinDirectory, 'spec.yaml')
      );
      assert(remoteSpec.length > 0, 'Expected staged spec.yaml in VM');

      // Second call skips upload because build-manifest.json matches.
      const secondStage = await stageServerMixinKit({
        localKitDirectory: localKitDir,
        version: manifest.extensionVersion,
        hostTransport: transport
      });
      assert.equal(secondStage.staged, false);
      t.diagnostic(`Staged kit verified at ${firstStage.serverMixinDirectory}`);

      // 2. Run sbx lifecycle commands over SSH via SbxControl.
      const control = new SbxControl(
        (cmd, opts) => transport.runCommand(cmd, opts),
        'sbx',
        undefined,
        (target) => transport.realpath(target)
      );
      await control.checkPrerequisites({ timeoutMs: 30_000 });
      let missing;
      try {
        missing = await control.lookup(`tauren-nonexistent-${runId}`, {
          timeoutMs: 30_000
        });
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
      assert.equal(missing, undefined);

      // 3. List, read (Trace Origin), and delete persisted sessions inside the VM.
      remoteTempRoot = path.posix.join('/tmp', `tauren-mp-sessions-${runId}`);
      const remoteWorkspace = path.posix.join(remoteTempRoot, 'workspace');
      const remoteStore = path.posix.join(remoteTempRoot, 'sessions');
      await transport.mkdir(remoteWorkspace);
      await transport.mkdir(remoteStore);

      const sessionFile = path.posix.join(
        remoteStore,
        '2026-01-01T00-00-00Z_mp1.jsonl'
      );
      const jsonl =
        [
          JSON.stringify({
            type: 'session',
            version: 3,
            id: `mp-session-${runId}`,
            timestamp: '2026-01-01T00:00:00.000Z',
            cwd: remoteWorkspace
          }),
          JSON.stringify({
            type: 'message',
            id: 'm1',
            parentId: null,
            timestamp: '2026-01-01T00:00:01.000Z',
            message: { role: 'user', content: 'Multipass remote session check' }
          })
        ].join('\n') + '\n';

      await transport.runCommandWithStdin(
        { executable: 'tee', args: [sessionFile] },
        Buffer.from(jsonl, 'utf8')
      );

      const sessions = await listSbxSessions({
        sbxSessionStore: remoteStore,
        sbxWorkspace: remoteWorkspace,
        hostTransport: transport
      });
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].path, sessionFile);
      assert.equal(sessions[0].firstMessage, 'Multipass remote session check');

      const discovery = await discoverSbxSessionFiles({
        sbxSessionStore: remoteStore,
        sbxWorkspace: remoteWorkspace,
        hostTransport: transport
      });
      assert.deepEqual(discovery.sessionFiles, [sessionFile]);

      await transport.rmFile(sessionFile);
      const afterDelete = await listSbxSessions({
        sbxSessionStore: remoteStore,
        sbxWorkspace: remoteWorkspace,
        hostTransport: transport
      });
      assert.equal(afterDelete.length, 0);
      t.diagnostic('Remote session listing, discovery, and deletion verified.');
    } finally {
      if (remoteTempRoot) {
        await harness.execSshBestEffort(['rm', '-rf', remoteTempRoot]);
      }
      await harness.dispose();
    }
  }
);
