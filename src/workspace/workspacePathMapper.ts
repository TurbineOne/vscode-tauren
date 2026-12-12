/**
 * Translates file paths between the canonical sandbox-host workspace `cwd`
 * (used by `pi-sbx`, `sbx`, and Pi) and the VS Code workspace URI:
 *
 * | Workspace topology | VS Code workspace URI (editor side) | Sandbox-host path (`sbx` / Pi `cwd`) |
 * | --- | --- | --- |
 * | Local workspace | `file:///Users/dev/project` | `/Users/dev/project` |
 * | Remote - SSH | `vscode-remote://ssh-remote+<host>/home/dev/project` | `/home/dev/project` |
 * | Local devcontainer | `vscode-remote://dev-container+<hex>/workspaces/project` | `/Users/dev/project` (`devcontainer.local_folder`) |
 * | Remote - SSH + devcontainer | `vscode-remote://dev-container+<hex>@ssh-remote+<host>/workspaces/project` | `/home/dev/project` (`devcontainer.local_folder`) |
 */
import * as path from 'node:path';
import * as vscode from 'vscode';

export type WorkspacePathMapperOptions = {
  /**
   * The VS Code workspace folder URI (`file://` or `vscode-remote://...`),
   * supplied from `vscode.workspace.workspaceFolders`.
   */
  workspaceUri: vscode.Uri;
  /**
   * Canonical workspace `cwd` on the sandbox host, used by `pi-sbx`, `sbx`,
   * and Pi. For local and plain Remote - SSH workspaces this matches the
   * workspace URI path; for devcontainers it comes from the host-side
   * `devcontainer.local_folder` label.
   */
  sandboxHostRoot: string;
};

/**
 * Translates file paths between the canonical sandbox-host workspace `cwd`
 * (used by `pi-sbx`, `sbx`, and Pi) and the VS Code workspace URI (`file://`,
 * `vscode-remote://ssh-remote+...`, `vscode-remote://dev-container+...`, or
 * `vscode-remote://dev-container+...@ssh-remote+...`).
 */
export class WorkspacePathMapper {
  /**
   * The VS Code workspace folder URI used to open editors and read files
   * through `workspace.fs`. Passed directly from `options.workspaceUri`.
   */
  public readonly workspaceUri: vscode.Uri;
  /**
   * The normalized canonical workspace root path on the sandbox host where
   * `pi-sbx` and `sbx` run. Derived by resolving `options.sandboxHostRoot`
   * with `sandboxPathApi`.
   */
  public readonly sandboxHostRoot: string;
  /**
   * True when the VS Code workspace is attached to a remote authority.
   * Derived from checking whether `options.workspaceUri.scheme !== 'file'`.
   */
  public readonly isRemote: boolean;
  /**
   * Path module matching the sandbox host OS so POSIX remote paths stay POSIX
   * even on Windows clients. Derived from `isWindowsSandboxHost` (`path.win32`
   * or `path.posix`).
   */
  private readonly sandboxPathApi: typeof path.posix | typeof path.win32;
  /**
   * True when the sandbox host uses Windows drive-letter or UNC paths rather
   * than POSIX paths. Derived by inspecting `options.sandboxHostRoot`.
   */
  private readonly isWindowsSandboxHost: boolean;

  public constructor(options: WorkspacePathMapperOptions) {
    this.workspaceUri = options.workspaceUri;
    this.isRemote = options.workspaceUri.scheme !== 'file';
    const rawRoot = options.sandboxHostRoot.trim();
    if (!rawRoot) {
      throw new Error(
        'WorkspacePathMapper requires a non-empty sandboxHostRoot.'
      );
    }
    this.isWindowsSandboxHost = isWindowsPath(rawRoot);
    this.sandboxPathApi = this.isWindowsSandboxHost ? path.win32 : path.posix;
    this.sandboxHostRoot = this.sandboxPathApi.resolve(rawRoot);
  }

  /**
   * Converts a sandbox-host path (absolute or workspace-relative) or a
   * matching workspace URI into a workspace-relative POSIX path, or
   * `undefined` if it escapes the workspace root.
   */
  public sandboxPathToRelativePath(filePath: string): string | undefined {
    const trimmed = filePath.trim();

    if (!trimmed) {
      return undefined;
    }

    // Only accept `file:` URIs for local workspaces so remote windows never
    // resolve local files by mistake.
    if (/^file:/i.test(trimmed)) {
      if (this.workspaceUri.scheme !== 'file') {
        return undefined;
      }

      const parsed = tryParseUri(trimmed);
      return parsed ? this.uriToRelativePath(parsed) : undefined;
    }

    // Validate `vscode-remote:` URIs against this workspace's scheme,
    // authority, and root path.
    if (/^vscode-remote:/i.test(trimmed)) {
      const parsed = tryParseUri(trimmed);
      return parsed ? this.uriToRelativePath(parsed) : undefined;
    }

    // Reject Windows drive or UNC paths when the sandbox host uses POSIX
    // paths.
    const isWinAbsolute = isWindowsPath(trimmed);

    if (isWinAbsolute && !this.isWindowsSandboxHost) {
      return undefined;
    }

    // Reject other URI schemes (such as `https:` or `untitled:`) without
    // misclassifying Windows drive letters.
    const isAbs = this.sandboxPathApi.isAbsolute(trimmed);
    if (!isWinAbsolute && !isAbs && hasUriScheme(trimmed)) {
      return undefined;
    }

    // Resolve the candidate against `sandboxHostRoot` and reject any
    // traversal that escapes the workspace.
    const resolved = this.sandboxPathApi.resolve(this.sandboxHostRoot, trimmed);
    const relative = this.sandboxPathApi.relative(
      this.sandboxHostRoot,
      resolved
    );

    if (escapesRoot(relative, this.sandboxPathApi)) {
      return undefined;
    }

    return relative.replace(/\\/g, '/');
  }

  /**
   * Converts a sandbox-host path (absolute or workspace-relative) or matching
   * workspace URI into a VS Code workspace URI, or `undefined` if it lies
   * outside the workspace root.
   */
  public sandboxPathToUri(filePath: string): vscode.Uri | undefined {
    const relativePath = this.sandboxPathToRelativePath(filePath);

    if (relativePath === undefined) {
      return undefined;
    }

    if (relativePath === '') {
      return this.workspaceUri;
    }

    const segments = relativePath
      .split('/')
      .filter((segment) => segment.length > 0);
    return vscode.Uri.joinPath(this.workspaceUri, ...segments);
  }

  /**
   * Converts a VS Code URI inside this workspace into a workspace-relative
   * POSIX path, or `undefined` if its scheme, authority, or path lies outside
   * the workspace root.
   */
  public uriToRelativePath(uri: vscode.Uri): string | undefined {
    if (
      uri.scheme !== this.workspaceUri.scheme ||
      uri.authority !== this.workspaceUri.authority
    ) {
      return undefined;
    }

    if (this.workspaceUri.scheme === 'file') {
      const root = path.resolve(this.workspaceUri.fsPath);
      const candidate = path.resolve(uri.fsPath);
      const relative = path.relative(root, candidate);

      if (escapesRoot(relative, path)) {
        return undefined;
      }

      return relative.replace(/\\/g, '/');
    }

    const root = path.posix.resolve('/', this.workspaceUri.path);
    const candidate = path.posix.resolve('/', uri.path);
    const relative = path.posix.relative(root, candidate);

    if (escapesRoot(relative, path.posix)) {
      return undefined;
    }

    return relative;
  }

  /**
   * Converts a VS Code URI inside this workspace into its canonical
   * sandbox-host path, or `undefined` if the URI lies outside the workspace
   * root.
   */
  public uriToSandboxPath(uri: vscode.Uri): string | undefined {
    const relativePath = this.uriToRelativePath(uri);

    if (relativePath === undefined) {
      return undefined;
    }

    if (relativePath === '') {
      return this.sandboxHostRoot;
    }

    const segments = relativePath
      .split('/')
      .filter((segment) => segment.length > 0);
    return this.sandboxPathApi.join(this.sandboxHostRoot, ...segments);
  }

  public isUriInsideWorkspace(uri: vscode.Uri): boolean {
    return this.uriToRelativePath(uri) !== undefined;
  }

  public isSandboxPathInsideWorkspace(filePath: string): boolean {
    return this.sandboxPathToRelativePath(filePath) !== undefined;
  }
}

export function getWorkspaceUriPath(uri: vscode.Uri): string {
  return uri.scheme === 'file' ? uri.fsPath : uri.path;
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function hasUriScheme(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value);
}

function tryParseUri(value: string): vscode.Uri | undefined {
  try {
    return vscode.Uri.parse(value);
  } catch {
    return undefined;
  }
}

function escapesRoot(
  relativePath: string,
  pathApi: Pick<typeof path, 'isAbsolute' | 'sep'>
): boolean {
  if (relativePath === '') {
    return false;
  }

  return (
    relativePath === '..' ||
    relativePath.startsWith(`..${pathApi.sep}`) ||
    relativePath.startsWith('../') ||
    pathApi.isAbsolute(relativePath)
  );
}
