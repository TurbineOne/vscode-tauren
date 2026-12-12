/**
 * Parses a VS Code workspace URI authority to determine whether the sandbox
 * host (where `pi-sbx`, `sbx`, and Docker run) is the local machine or a
 * Remote - SSH Linux host.
 *
 * Supported authorities:
 * - `file://` -> `{ kind: 'local' }`
 * - `vscode-remote://dev-container+<hex>/...` -> `{ kind: 'local', devContainerHex }`
 * - `vscode-remote://attached-container+<hex>/...` -> `{ kind: 'local' }`
 * - `vscode-remote://ssh-remote+<host>/...` -> `{ kind: 'ssh', sshHost }`
 * - `vscode-remote://dev-container+<hex>@ssh-remote+<host>/...` -> `{ kind: 'ssh', sshHost, devContainerHex }`
 * - `vscode-remote://attached-container+<hex>@ssh-remote+<host>/...` -> `{ kind: 'ssh', sshHost }`
 */
import type * as vscode from 'vscode';

export type WorkspaceAuthorityTarget =
  | {
      /** Sandbox host runs on the local machine. */
      kind: 'local';
      /** Hex-encoded devcontainer config when attached to a local devcontainer. */
      devContainerHex?: string;
    }
  | {
      /** Sandbox host runs on a remote Linux host reached via OpenSSH. */
      kind: 'ssh';
      /** OpenSSH host alias or hostname parsed from `ssh-remote+<host>`. */
      sshHost: string;
      /** Hex-encoded devcontainer config when inside a remote devcontainer. */
      devContainerHex?: string;
    }
  | {
      /** Remote scheme or authority that does not expose an SSH sandbox host. */
      kind: 'unsupported';
      scheme: string;
      authority: string;
    };

/**
 * Classifies a VS Code workspace URI to determine where `pi-sbx` and `sbx`
 * should execute.
 */
export function parseWorkspaceAuthority(
  uri: Pick<vscode.Uri, 'scheme' | 'authority'>
): WorkspaceAuthorityTarget {
  if (uri.scheme === 'file') {
    return { kind: 'local' };
  }

  if (uri.scheme !== 'vscode-remote') {
    return {
      kind: 'unsupported',
      scheme: uri.scheme,
      authority: uri.authority
    };
  }

  const authority = uri.authority.trim();

  // Plain Remote - SSH: `ssh-remote+<host>`
  const sshMatch = /^ssh-remote\+(.+)$/.exec(authority);
  if (sshMatch) {
    const sshHost = decodeAndValidateSshHost(sshMatch[1]);
    return sshHost
      ? { kind: 'ssh', sshHost }
      : { kind: 'unsupported', scheme: uri.scheme, authority };
  }

  // Compound Remote - SSH + devcontainer:
  // `dev-container+<hex>@ssh-remote+<host>`
  const remoteDevContainerMatch =
    /^dev-container\+([0-9a-fA-F]+)@ssh-remote\+(.+)$/.exec(authority);
  if (remoteDevContainerMatch) {
    const sshHost = decodeAndValidateSshHost(remoteDevContainerMatch[2]);
    return sshHost
      ? {
          kind: 'ssh',
          sshHost,
          devContainerHex: remoteDevContainerMatch[1]
        }
      : { kind: 'unsupported', scheme: uri.scheme, authority };
  }

  // Compound Remote - SSH + attached container:
  // `attached-container+<hex>@ssh-remote+<host>`
  const remoteAttachedMatch =
    /^attached-container\+([0-9a-fA-F]+)@ssh-remote\+(.+)$/.exec(authority);
  if (remoteAttachedMatch) {
    const sshHost = decodeAndValidateSshHost(remoteAttachedMatch[2]);
    return sshHost
      ? { kind: 'ssh', sshHost }
      : { kind: 'unsupported', scheme: uri.scheme, authority };
  }

  // Local devcontainer: `dev-container+<hex>`
  const localDevContainerMatch = /^dev-container\+([0-9a-fA-F]+)$/.exec(
    authority
  );
  if (localDevContainerMatch) {
    return {
      kind: 'local',
      devContainerHex: localDevContainerMatch[1]
    };
  }

  // Local attached container: `attached-container+<hex>`
  if (/^attached-container\+[0-9a-fA-F]+$/.test(authority)) {
    return { kind: 'local' };
  }

  return {
    kind: 'unsupported',
    scheme: uri.scheme,
    authority
  };
}

/**
 * Decodes percent-encoded characters in a Remote - SSH host label and rejects
 * values that could be interpreted as OpenSSH flags or contain whitespace/NUL.
 */
function decodeAndValidateSshHost(rawHost: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHost).trim();
  } catch {
    return undefined;
  }

  if (
    !decoded ||
    decoded.startsWith('-') ||
    /[\s\0]/.test(decoded)
  ) {
    return undefined;
  }

  return decoded;
}
