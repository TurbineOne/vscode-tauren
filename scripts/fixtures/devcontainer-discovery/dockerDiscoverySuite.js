'use strict';

/**
 * Shared real-Docker test suite for `src/devcontainer/discovery.ts`.
 *
 * Starts real `alpine:3` containers with `devcontainer.*` labels and bind
 * mounts via `SandboxHostTransport` so the exact same scenarios exercise both:
 *   1. Local devcontainers (`LocalSandboxHostTransport` on the host's Docker)
 *   2. Remote - SSH devcontainers (`SshSandboxHostTransport` on the Multipass VM)
 */

const assert = require('node:assert/strict');
const path = require('node:path');

const TEST_IMAGE = 'alpine:3';

/**
 * Minimal `vscode.Uri`-compatible object for Node-only real-Docker tests.
 */
function makeRemoteUri(authority, containerPath) {
  return {
    scheme: 'vscode-remote',
    authority,
    path: containerPath,
    fsPath: containerPath
  };
}

function encodeAuthorityHex(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('hex');
}

/**
 * Runs the full real-Docker devcontainer discovery suite against `hostTransport`.
 *
 * @param {{
 *   hostTransport: import('../../../out/sbx/hostTransport').SandboxHostTransport,
 *   sshHost?: string,
 *   t: { diagnostic: (msg: string) => void }
 * }} options
 */
async function runRealDockerDiscoverySuite(options) {
  const {
    DevcontainerDiscoveryError,
    discoverDevcontainer,
    RemoteName
  } = require('../../../out/devcontainer/discovery');
  const { hostTransport, sshHost, t } = options;

  const runId = `tauren-dc-${Date.now().toString(36)}`;
  const homeDir = await hostTransport.getHomeDirectory();
  const baseDir = path.posix.join(homeDir, '.tauren-test-discovery', runId);
  const projectA = path.posix.join(baseDir, 'project-a');
  const projectB = path.posix.join(baseDir, 'project-b');
  const createdContainers = [];

  const formatAuthority = (hex) =>
    sshHost ? `dev-container+${hex}@ssh-remote+${sshHost}` : `dev-container+${hex}`;

  const startContainer = async (name, extraArgs) => {
    const result = await hostTransport.runCommand(
      {
        executable: 'docker',
        args: [
          'run',
          '-d',
          '--name',
          name,
          ...extraArgs,
          TEST_IMAGE,
          'sleep',
          '180'
        ]
      },
      { timeoutMs: 120_000 }
    );
    const id = result.stdout.trim();
    createdContainers.push(name);
    return id;
  };

  try {
    // Ensure alpine:3 is available before starting containers.
    await hostTransport.runCommand(
      { executable: 'docker', args: ['image', 'inspect', TEST_IMAGE] },
      { timeoutMs: 30_000 }
    ).catch(async () => {
      await hostTransport.runCommand(
        { executable: 'docker', args: ['pull', TEST_IMAGE] },
        { timeoutMs: 120_000 }
      );
    });

    await hostTransport.mkdir(projectA);
    await hostTransport.mkdir(projectB);

    const configA = path.posix.join(projectA, '.devcontainer', 'devcontainer.json');
    const configB = path.posix.join(projectB, '.devcontainer', 'devcontainer.json');
    const metadataA = JSON.stringify([
      { remoteUser: 'initial' },
      { remoteUser: 'devuser', workspaceFolder: '/workspaces/project-a' }
    ]);

    // 1. Standard devcontainer with metadata remoteUser and no docker.sock.
    const containerAName = `${runId}-a`;
    const containerAId = await startContainer(containerAName, [
      '--label',
      `devcontainer.local_folder=${projectA}`,
      '--label',
      `devcontainer.config_file=${configA}`,
      '--label',
      `devcontainer.metadata=${metadataA}`,
      '-v',
      `${projectA}:/workspaces/project-a`
    ]);

    // 2. Second devcontainer with /var/run/docker.sock bind-mounted.
    const containerBName = `${runId}-b`;
    const containerBId = await startContainer(containerBName, [
      '--label',
      `devcontainer.local_folder=${projectB}`,
      '--label',
      `devcontainer.config_file=${configB}`,
      '--label',
      'devcontainer.metadata=[{"remoteUser":"builder"}]',
      '-v',
      `${projectB}:/workspaces/project-b`,
      '-v',
      '/var/run/docker.sock:/var/run/docker.sock'
    ]);

    // Verify authority matching picks container A and reads all fields accurately.
    const hexA = encodeAuthorityHex({ hostPath: projectA, configFile: { path: configA } });
    const discoveredA = await discoverDevcontainer({
      workspaceUri: makeRemoteUri(formatAuthority(hexA), '/workspaces/project-a'),
      remoteName: RemoteName.DevContainer,
      hostTransport
    });
    assert(discoveredA, 'Expected container A to be discovered');
    assert.equal(discoveredA.containerId, containerAId);
    assert.equal(discoveredA.containerName, containerAName);
    assert.equal(discoveredA.localFolder, projectA);
    assert.equal(discoveredA.containerWorkspace, '/workspaces/project-a');
    assert.equal(discoveredA.remoteUser, 'devuser');
    assert.equal(discoveredA.hasDockerSock, false);
    assert.equal(discoveredA.configFile, configA);

    // Verify container B detects hasDockerSock === true and remoteUser === 'builder'.
    const hexB = encodeAuthorityHex({ hostPath: projectB });
    const discoveredB = await discoverDevcontainer({
      workspaceUri: makeRemoteUri(formatAuthority(hexB), '/workspaces/project-b'),
      remoteName: RemoteName.DevContainer,
      hostTransport
    });
    assert(discoveredB, 'Expected container B to be discovered');
    assert.equal(discoveredB.containerId, containerBId);
    assert.equal(discoveredB.localFolder, projectB);
    assert.equal(discoveredB.containerWorkspace, '/workspaces/project-b');
    assert.equal(discoveredB.remoteUser, 'builder');
    assert.equal(discoveredB.hasDockerSock, true);

    // 3. Ambiguous multi-container match (two Compose-like containers sharing
    //    the same devcontainer.local_folder and mount path).
    const containerA2Name = `${runId}-a2`;
    const containerA2Id = await startContainer(containerA2Name, [
      '--label',
      `devcontainer.local_folder=${projectA}`,
      '--label',
      `devcontainer.config_file=${configA}`,
      '--label',
      `devcontainer.metadata=${metadataA}`,
      '-v',
      `${projectA}:/workspaces/project-a`
    ]);

    // Without a picker, ambiguous match throws DevcontainerDiscoveryError('ambiguous').
    await assert.rejects(
      discoverDevcontainer({
        workspaceUri: makeRemoteUri(formatAuthority(hexA), '/workspaces/project-a'),
        remoteName: RemoteName.DevContainer,
        hostTransport
      }),
      (err) =>
        err instanceof DevcontainerDiscoveryError && err.kind === 'ambiguous'
    );

    // With a picker, ambiguous match returns the user-selected container.
    let pickerCandidatesCount = 0;
    const picked = await discoverDevcontainer({
      workspaceUri: makeRemoteUri(formatAuthority(hexA), '/workspaces/project-a'),
      remoteName: RemoteName.DevContainer,
      hostTransport,
      pickContainer: async (candidates) => {
        pickerCandidatesCount = candidates.length;
        return candidates.find((c) => c.containerId === containerA2Id);
      }
    });
    assert.equal(pickerCandidatesCount, 2);
    assert.equal(picked?.containerId, containerA2Id);

    t.diagnostic(
      `Verified real-Docker discovery (${sshHost ? `ssh:${sshHost}` : 'local'}): ` +
        `A=${containerAName}, B=${containerBName}, ambiguous=${containerA2Name}`
    );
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
  runRealDockerDiscoverySuite
};
