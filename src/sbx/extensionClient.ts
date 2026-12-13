import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { AgentClientOptions } from '../agent/types';
import { getSbxSettings } from '../settings/taurenSettings';
import {
  assertSupportedRemoteEnvironment,
  RemoteName
} from '../devcontainer/discovery';
import { composeSandboxCommand } from './commandComposition';
import { packagedSandboxKits, runPiSbxCommand } from './commandProvider';
import { resolveExistingWorkspace } from './configuration';
import {
  LocalSandboxHostTransport,
  SshSandboxHostTransport,
  type SandboxHostTransport
} from './hostTransport';
import type { SandboxLifecycleOptions } from './lifecycle';
import { stageServerMixinKit } from './remoteAssetStaging';
import { SbxClient } from './sbxClient';

/**
 * Resolves the appropriate `SandboxHostTransport` for the active VS Code
 * workspace URI (`LocalSandboxHostTransport` for local workspaces and local
 * devcontainers, `SshSandboxHostTransport` for Remote - SSH workspaces).
 * Rejects unsupported remote environments (such as Codespaces or tunnels).
 */
export function createSandboxHostTransportForWorkspace(
  workspaceUri: vscode.Uri | undefined = vscode.workspace.workspaceFolders?.[0]?.uri,
  remoteName: RemoteName = RemoteName.fromString(vscode.env.remoteName)
): SandboxHostTransport {
  if (!workspaceUri) {
    return new LocalSandboxHostTransport();
  }

  const target = assertSupportedRemoteEnvironment(workspaceUri, remoteName);
  if (target.kind === 'ssh') {
    return new SshSandboxHostTransport({ sshHost: target.sshHost });
  }

  return new LocalSandboxHostTransport();
}

/** SBX needs a real project mount. Never substitute the Pi home-directory fallback. */
function requireWorkspace(workspace: string | undefined): string {
  if (!workspace) throw new Error('Open a local workspace folder before using Docker Sandboxes.');
  return workspace;
}

function readServerMixinManifest(
  serverMixinDirectory: string
): { extensionVersion: string; serverVersion: string; piSdkVersion: string } {
  try {
    const value = JSON.parse(readFileSync(path.join(serverMixinDirectory, 'build-manifest.json'), 'utf8'));
    if (!value || !['extensionVersion', 'serverVersion', 'piSdkVersion'].every(key => typeof value[key] === 'string' && value[key])) {
      throw new Error('Invalid manifest');
    }
    return value;
  } catch (cause) {
    throw new Error('Tauren’s Docker Sandboxes kit is missing or invalid. Reinstall the extension or rebuild its sandbox kits.', { cause });
  }
}

/** Resolve the same store and identity for discovery and the client, without starting a VM.
 * `pi-sbx command` prints the version 1 JSON specification defining values such as
 * options.name and options.env.PI_CODING_AGENT_SESSION_DIR instead of Tauren's defaults.
 */
export async function resolveSbxWorkspace(
  workspace: string | undefined,
  extensionDirectory: string,
  onDiagnostic?: (message: string) => void,
  env?: NodeJS.ProcessEnv,
  hostTransport?: SandboxHostTransport
) {
  const canonicalWorkspace = await resolveExistingWorkspace(
    requireWorkspace(workspace),
    hostTransport
  );
  const settings = getSbxSettings();
  const kits = packagedSandboxKits(extensionDirectory);
  const stagedKit =
    hostTransport?.kind === 'ssh'
      ? await stageServerMixinKit({
          localKitDirectory: kits.serverMixinDirectory,
          version: readServerMixinManifest(kits.serverMixinDirectory).extensionVersion,
          hostTransport
        })
      : { serverMixinDirectory: kits.serverMixinDirectory };
  const result = await runPiSbxCommand(settings.commandArgs, {
    workspace: canonicalWorkspace,
    workspaceTrusted: vscode.workspace.isTrusted,
    ...(hostTransport ? { hostTransport } : {}),
    ...(env ? { env } : {})
  });
  if (result.stderr) onDiagnostic?.(result.stderr);
  const composed = await composeSandboxCommand(result.response, {
    ...settings,
    workspace: canonicalWorkspace,
    serverMixinDirectory: stagedKit.serverMixinDirectory,
    ...(hostTransport ? { hostTransport } : {})
  });
  return {
    workspace: composed.workspace,
    sandboxName: composed.sandboxName,
    sessionDirectory: composed.sessionDirectory,
    env: composed.env
  };
}

/** Use the installed mixin's manifest, not the extension package version, to
 * check the server and Pi release lines at initialize. */
export function createSbxExtensionClient(
  options: AgentClientOptions,
  extensionDirectory: string,
  workspace: string | undefined,
  onDiagnostic: (message: string) => void,
  hostTransport?: SandboxHostTransport,
  resolveWorkspace?: () => Promise<string>,
  onSandboxReady?: SandboxLifecycleOptions['onSandboxReady']
): SbxClient {
  const cwd = requireWorkspace(workspace);
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting Docker Sandboxes.');
  const { serverMixinDirectory } = packagedSandboxKits(extensionDirectory);
  const manifest = readServerMixinManifest(serverMixinDirectory);
  return new SbxClient({ ...options, cwd, lifecycle: {
    ...getSbxSettings(), extensionDirectory, workspace: cwd, workspaceTrusted: true,
    clientVersion: manifest.extensionVersion, expectedServerVersion: manifest.serverVersion,
    expectedPiVersion: manifest.piSdkVersion, onDiagnostic,
    ...(hostTransport ? { hostTransport } : {}),
    ...(resolveWorkspace ? { resolveWorkspace } : {}),
    ...(onSandboxReady ? { onSandboxReady } : {})
  } });
}
