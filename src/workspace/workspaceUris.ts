import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  getWorkspaceUriPath,
  WorkspacePathMapper
} from './workspacePathMapper';

type WorkspaceFolderLike = Pick<vscode.WorkspaceFolder, 'uri'>;

export function resolveWorkspaceFileUri(
  filePath: string,
  pathMapper?: WorkspacePathMapper
): vscode.Uri | undefined {
  if (pathMapper) {
    return pathMapper.sandboxPathToUri(filePath);
  }

  return resolveWorkspaceFileUriInFolders(
    filePath,
    vscode.workspace.workspaceFolders ?? []
  );
}

export function resolveFileReferenceUri(
  filePath: string
): vscode.Uri | undefined {
  return resolveFileReferenceUriInFolders(
    filePath,
    vscode.workspace.workspaceFolders ?? []
  );
}

export function resolveWorkspaceFileUriInFolders(
  filePath: string,
  workspaceFolders: readonly WorkspaceFolderLike[]
): vscode.Uri | undefined {
  const normalizedInput = filePath.trim();

  if (!normalizedInput || workspaceFolders.length === 0) {
    return undefined;
  }

  // Match absolute paths and explicit URIs against any open workspace folder.
  if (isAbsoluteOrUriReference(normalizedInput)) {
    for (const folder of workspaceFolders) {
      const resolved = createFolderPathMapper(folder).sandboxPathToUri(
        normalizedInput
      );

      if (resolved) {
        return resolved;
      }
    }

    return undefined;
  }

  // Resolve relative paths only against the primary workspace folder.
  return createFolderPathMapper(workspaceFolders[0]).sandboxPathToUri(
    normalizedInput
  );
}

export function resolveFileReferenceUriInFolders(
  filePath: string,
  workspaceFolders: readonly WorkspaceFolderLike[]
): vscode.Uri | undefined {
  const normalizedInput = filePath.trim();

  if (!normalizedInput) {
    return undefined;
  }

  if (/^(?:file|vscode-remote):/i.test(normalizedInput)) {
    try {
      return vscode.Uri.parse(normalizedInput);
    } catch {
      return undefined;
    }
  }

  const workspaceFolder = workspaceFolders[0];

  if (path.isAbsolute(normalizedInput) || path.posix.isAbsolute(normalizedInput)) {
    if (workspaceFolder?.uri.scheme === 'vscode-remote') {
      return workspaceFolder.uri.with({
        path: path.posix.normalize(normalizedInput)
      });
    }

    return vscode.Uri.file(path.normalize(normalizedInput));
  }

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalizedInput)) {
    return undefined;
  }

  if (!workspaceFolder) {
    return undefined;
  }

  if (workspaceFolder.uri.scheme === 'vscode-remote') {
    return workspaceFolder.uri.with({
      path: path.posix.resolve(workspaceFolder.uri.path, normalizedInput)
    });
  }

  return vscode.Uri.file(
    path.resolve(workspaceFolder.uri.fsPath, normalizedInput)
  );
}

export function resolveWorkspaceImageUri(
  src: string,
  pathMapper?: WorkspacePathMapper
): vscode.Uri | undefined {
  const decodedPath = decodeImagePath(src);

  if (!decodedPath) {
    return undefined;
  }

  if (pathMapper) {
    return pathMapper.sandboxPathToUri(decodedPath);
  }

  return resolveWorkspaceFileUriInFolders(
    decodedPath,
    vscode.workspace.workspaceFolders ?? []
  );
}

export function isSupportedLocalImagePath(filePath: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(filePath);
}

export function isUriInsideWorkspace(
  uri: vscode.Uri,
  pathMapper?: WorkspacePathMapper
): boolean {
  if (pathMapper) {
    return pathMapper.isUriInsideWorkspace(uri);
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);

  if (workspaceFolder) {
    return true;
  }

  return (vscode.workspace.workspaceFolders ?? []).some((folder) =>
    createFolderPathMapper(folder).isUriInsideWorkspace(uri)
  );
}

function createFolderPathMapper(
  folder: WorkspaceFolderLike
): WorkspacePathMapper {
  return new WorkspacePathMapper({
    workspaceUri: folder.uri,
    sandboxHostRoot: getWorkspaceUriPath(folder.uri)
  });
}

function isAbsoluteOrUriReference(value: string): boolean {
  return (
    /^(?:file|vscode-remote):/i.test(value) ||
    path.isAbsolute(value) ||
    path.posix.isAbsolute(value)
  );
}

function decodeImagePath(src: string): string | undefined {
  const withoutFragment = src.split('#', 1)[0]?.split('?', 1)[0]?.trim() ?? '';

  if (!withoutFragment) {
    return undefined;
  }

  try {
    return decodeURIComponent(withoutFragment);
  } catch {
    return withoutFragment;
  }
}
