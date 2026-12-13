/**
 * Host-side discovery of the active VS Code devcontainer over
 * `SandboxHostTransport` (local or Remote - SSH).
 *
 * VS Code and the Dev Containers extension do not expose a public API for
 * querying a devcontainer's container ID, mounts, or Linux host workspace
 * folder. Because Tauren runs in the UI extension host (`extensionKind: ["ui"]`),
 * it queries the Docker daemon on the sandbox host via `docker ps` and
 * `docker inspect`, reads standard `devcontainer.*` labels and bind mounts,
 * and correlates them with the active workspace URI authority.
 *
 * VS Code attaches to containers in two modes, encoding target metadata as a
 * hex-encoded UTF-8 string in the URI authority:
 * - `dev-container+<hex>` ("Reopen in Container"): the container was started
 *   by the Dev Containers CLI and carries `devcontainer.local_folder`,
 *   `devcontainer.config_file`, and `devcontainer.metadata` labels. The hex
 *   payload decodes to JSON such as `{"hostPath":"/home/dev/project",
 *   "configFile":{"path":"..."}}` (or a plain host path in older formats).
 * - `attached-container+<hex>` ("Attach to Running Container"): the container
 *   may have been started manually with `docker run` or `docker compose` and
 *   often has no `devcontainer.*` labels. The hex payload decodes to JSON such
 *   as `{"containerName":"/my-running-container"}`.
 *
 * Discovery resolves the active container in two stages:
 * 1. Matching the container (`matchDevcontainerCandidates`): match
 *    `decodedAuthority.containerName` against `docker inspect`'s `Name` first
 *    (covering unlabeled attached containers), then `devcontainer.local_folder`
 *    (disambiguating multi-devcontainer repos with `devcontainer.config_file`
 *    and the open workspace path), and finally fall back to matching the open
 *    workspace path against bind mounts—prompting with a picker if ambiguous.
 * 2. Resolving `localFolder` (`parseDockerInspectContainer`): prefer the
 *    `devcontainer.local_folder` label; if absent, inspect `Mounts` for a
 *    `bind` mount whose `Destination` covers the open VS Code workspace path
 *    and use its `Source`. Attached containers without a host bind mount
 *    cannot provide a `localFolder` for `sbx` and fail with `not-found`.
 */

import * as path from 'node:path';
import type * as vscode from 'vscode';
import type { SandboxHostTransport } from '../sbx/hostTransport';
import {
  parseWorkspaceAuthority,
  type WorkspaceAuthorityTarget
} from '../workspace/workspaceAuthority';

export enum RemoteName {
  Local = 'local',
  SshRemote = 'ssh-remote',
  DevContainer = 'dev-container',
  AttachedContainer = 'attached-container',
  Unknown = 'unknown'
}

const KNOWN_REMOTE_VALUES: ReadonlySet<string> = new Set([
  RemoteName.SshRemote,
  RemoteName.DevContainer,
  RemoteName.AttachedContainer
]);

export namespace RemoteName {
  export function fromString(value: string | undefined): RemoteName {
    if (!value) {
      return RemoteName.Local;
    }
    return KNOWN_REMOTE_VALUES.has(value)
      ? (value as RemoteName)
      : RemoteName.Unknown;
  }
}

const DEFAULT_DOCKER_TIMEOUT_MS = 15_000;
const DOCKER_SOCK_PATH = '/var/run/docker.sock';

export type DevcontainerDiscoveryErrorKind =
  | 'unsupported-remote'
  | 'not-found'
  | 'ambiguous'
  | 'docker-failed';

export class DevcontainerDiscoveryError extends Error {
  public constructor(
    public readonly kind: DevcontainerDiscoveryErrorKind,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'DevcontainerDiscoveryError';
  }
}

export interface DevcontainerInfo {
  /** Full Docker container ID reported by `docker inspect`. */
  readonly containerId: string;
  /** Container name from `docker inspect` with any leading `/` stripped. */
  readonly containerName: string;
  /**
   * Canonical host workspace directory from `devcontainer.local_folder` (or the
   * workspace bind-mount source for `attached-container` windows). Passed to
   * `pi-sbx`, `sbx`, and `WorkspacePathMapper`.
   */
  readonly localFolder: string;
  /** Workspace mount path inside the container (for example `/workspaces/repo`). */
  readonly containerWorkspace: string;
  /**
   * Effective user inside the container for `docker exec -u`, derived from
   * `devcontainer.metadata` (`remoteUser`), then `Config.User`, then `'root'`.
   */
  readonly remoteUser: string;
  /** True when `/var/run/docker.sock` is mounted into the container. */
  readonly hasDockerSock: boolean;
  /** Host path to `devcontainer.json` from `devcontainer.config_file`, if set. */
  readonly configFile?: string;
}

export interface DecodedDevContainerAuthority {
  /** Host workspace path decoded from the `dev-container+<hex>` authority. */
  readonly hostPath?: string;
  /** Config file path decoded from the authority JSON, if present. */
  readonly configFile?: string;
  /** Container name decoded from an `attached-container+<hex>` authority. */
  readonly containerName?: string;
  /** Raw UTF-8 string decoded from the hex authority payload. */
  readonly raw: string;
}

export interface DevcontainerDiscoveryOptions {
  /** Active VS Code workspace URI (e.g. `vscode-remote://dev-container+.../workspaces/repo`). */
  readonly workspaceUri: vscode.Uri;
  /** Parsed `vscode.env.remoteName` via `RemoteName.fromString(...)`. */
  readonly remoteName: RemoteName;
  /** Sandbox host transport (local or SSH) where Docker runs. */
  readonly hostTransport: SandboxHostTransport;
  /** Docker CLI executable name (defaults to `'docker'`). */
  readonly dockerExecutable?: string;
  /** Timeout in milliseconds for each Docker CLI invocation (defaults to 15s). */
  readonly timeoutMs?: number;
  /**
   * Optional explicit picker invoked when multiple running containers match or
   * when an `attached-container` window cannot be matched unambiguously.
   */
  readonly pickContainer?: (
    candidates: readonly DevcontainerInfo[]
  ) => Promise<DevcontainerInfo | undefined>;
}

/**
 * Returns `true` when `remoteName` indicates a devcontainer window.
 */
export function isDevcontainerRemoteName(remoteName: RemoteName): boolean {
  return (
    remoteName === RemoteName.DevContainer ||
    remoteName === RemoteName.AttachedContainer
  );
}

/**
 * Validates that the active workspace URI and `RemoteName` belong to one of
 * Tauren's four supported topologies (local, local devcontainer, Remote - SSH,
 * or Remote - SSH + devcontainer). Throws a clear
 * `DevcontainerDiscoveryError('unsupported-remote', ...)` otherwise.
 */
export function assertSupportedRemoteEnvironment(
  workspaceUri: vscode.Uri,
  remoteName: RemoteName
): Exclude<WorkspaceAuthorityTarget, { kind: 'unsupported' }> {
  if (remoteName === RemoteName.Unknown) {
    throw new DevcontainerDiscoveryError(
      'unsupported-remote',
      'Tauren does not support this remote environment. ' +
        'Supported workspaces are local folders, local devcontainers, ' +
        'Remote - SSH, and Remote - SSH devcontainers.'
    );
  }

  const target = parseWorkspaceAuthority(workspaceUri);
  if (target.kind === 'unsupported') {
    throw new DevcontainerDiscoveryError(
      'unsupported-remote',
      `Tauren does not support workspace authority "${target.scheme}://${target.authority}". ` +
        'Supported workspaces are local folders, local devcontainers, ' +
        'Remote - SSH, and Remote - SSH devcontainers.'
    );
  }

  return target;
}

/**
 * Decodes the hex payload from a `dev-container+<hex>` or
 * `attached-container+<hex>` VS Code remote authority.
 *
 * VS Code encodes either a JSON object (such as `{"hostPath":"/home/dev/repo"}`
 * or `{"containerName":"/my_dev"}`) or, in older formats, a plain UTF-8 path.
 */
export function decodeDevContainerAuthorityHex(
  hex: string
): DecodedDevContainerAuthority | undefined {
  const trimmed = hex.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length % 2 !== 0 ||
    !/^[0-9a-fA-F]+$/.test(trimmed)
  ) {
    return undefined;
  }

  const raw = Buffer.from(trimmed, 'hex').toString('utf8').trim();
  if (!raw) {
    return undefined;
  }

  // Try JSON object first (standard VS Code Dev Containers format).
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const hostPath = firstNonEmptyString(
        parsed.hostPath,
        parsed.localFolder,
        parsed.folderPath
      );
      const configFile = extractConfigFilePath(parsed.configFile);
      const containerName = stripLeadingSlash(
        firstNonEmptyString(parsed.containerName)
      );
      return {
        ...(hostPath ? { hostPath } : {}),
        ...(configFile ? { configFile } : {}),
        ...(containerName ? { containerName } : {}),
        raw
      };
    } catch {
      return { raw };
    }
  }

  // Plain path fallback (older `dev-container+<hex-of-path>` format).
  return {
    hostPath: raw,
    raw
  };
}

/**
 * Parses a single container entry from `docker inspect` JSON into a
 * `DevcontainerInfo` record. Returns `undefined` if the container has no
 * resolvable host workspace folder.
 */
export function parseDockerInspectContainer(
  raw: unknown,
  workspacePathHint?: string
): DevcontainerInfo | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }

  const record = raw as Record<string, unknown>;
  const containerId = firstNonEmptyString(record.Id);
  if (!containerId) {
    return undefined;
  }

  const containerName =
    stripLeadingSlash(firstNonEmptyString(record.Name)) ??
    containerId.slice(0, 12);
  const config = asRecord(record.Config);
  const labels = asStringMap(config?.Labels);
  const mounts = parseDockerMounts(record.Mounts);
  const metadata = parseDevcontainerMetadata(labels['devcontainer.metadata']);

  const labeledLocalFolder = labels['devcontainer.local_folder']?.trim();
  const configFile = labels['devcontainer.config_file']?.trim() || undefined;
  const normalizedHint = normalizePosixPath(workspacePathHint);

  // Locate the bind mount that backs the workspace. Prefer an exact match on
  // `devcontainer.local_folder`, then fall back to the mount covering the
  // workspace URI path (needed for `attached-container` windows without labels).
  const workspaceMount = findWorkspaceMount(
    mounts,
    labeledLocalFolder,
    normalizedHint
  );

  const localFolder = labeledLocalFolder || workspaceMount?.source;
  if (!localFolder) {
    return undefined;
  }

  const containerWorkspace = resolveContainerWorkspace(
    workspaceMount,
    localFolder,
    metadata.workspaceFolder,
    normalizedHint,
    firstNonEmptyString(config?.WorkingDir)
  );

  const remoteUser = resolveRemoteUser(
    metadata.remoteUser,
    firstNonEmptyString(config?.User)
  );

  const hasDockerSock = mounts.some(
    (mount) =>
      mount.destination === DOCKER_SOCK_PATH ||
      mount.source === DOCKER_SOCK_PATH
  );

  return {
    containerId,
    containerName,
    localFolder,
    containerWorkspace,
    remoteUser,
    hasDockerSock,
    ...(configFile ? { configFile } : {})
  };
}

/**
 * Discovers the active devcontainer on the sandbox host via `docker ps` and
 * `docker inspect`.
 *
 * Returns `undefined` when the active workspace is not a devcontainer window
 * (for example, a plain local or plain Remote - SSH workspace). Throws
 * `DevcontainerDiscoveryError` for unsupported remotes, Docker failures,
 * missing containers, or unresolved ambiguous matches.
 */
export async function discoverDevcontainer(
  options: DevcontainerDiscoveryOptions
): Promise<DevcontainerInfo | undefined> {
  const target = assertSupportedRemoteEnvironment(
    options.workspaceUri,
    options.remoteName
  );

  const isDevcontainer =
    isDevcontainerRemoteName(options.remoteName) ||
    Boolean(target.devContainerHex);
  if (!isDevcontainer) {
    return undefined;
  }

  const docker = options.dockerExecutable ?? 'docker';
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS;
  const workspacePath = normalizePosixPath(
    options.workspaceUri.scheme === 'file'
      ? options.workspaceUri.fsPath
      : options.workspaceUri.path
  );
  const decodedAuthority = target.devContainerHex
    ? decodeDevContainerAuthorityHex(target.devContainerHex)
    : undefined;

  const containerIds = await listRunningContainerIds(
    options.hostTransport,
    docker,
    timeoutMs
  );
  if (containerIds.length === 0) {
    throw new DevcontainerDiscoveryError(
      'not-found',
      'No running Docker containers were found on the sandbox host for this devcontainer workspace.'
    );
  }

  const inspectEntries = await inspectContainers(
    options.hostTransport,
    docker,
    containerIds,
    timeoutMs
  );

  const candidates: Array<{
    info: DevcontainerInfo;
    hasDevcontainerLabel: boolean;
  }> = [];
  for (const entry of inspectEntries) {
    const info = parseDockerInspectContainer(entry, workspacePath);
    if (!info) {
      continue;
    }
    const labels = asStringMap(asRecord(asRecord(entry)?.Config)?.Labels);
    candidates.push({
      info,
      hasDevcontainerLabel: Boolean(labels['devcontainer.local_folder']?.trim())
    });
  }

  const matched = matchDevcontainerCandidates(
    candidates,
    decodedAuthority,
    workspacePath
  );

  if (matched.length === 1) {
    return matched[0];
  }

  if (matched.length === 0) {
    throw new DevcontainerDiscoveryError(
      'not-found',
      'Could not find a running devcontainer matching this workspace on the sandbox host. ' +
        'Ensure the devcontainer is running and Docker is reachable.'
    );
  }

  // Multiple containers matched: ask the user explicitly rather than guessing.
  if (options.pickContainer) {
    const selected = await options.pickContainer(matched);
    if (selected) {
      return selected;
    }
  }

  const names = matched.map((item) => item.containerName).join(', ');
  throw new DevcontainerDiscoveryError(
    'ambiguous',
    `Multiple running containers match this devcontainer workspace (${names}). ` +
      'Select the target container when prompted to continue.'
  );
}

async function listRunningContainerIds(
  hostTransport: SandboxHostTransport,
  docker: string,
  timeoutMs: number
): Promise<string[]> {
  try {
    const result = await hostTransport.runCommand(
      { executable: docker, args: ['ps', '--no-trunc', '--format', '{{.ID}}'] },
      { timeoutMs }
    );
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DevcontainerDiscoveryError(
      'docker-failed',
      `Failed to list running Docker containers on the sandbox host: ${detail}`,
      { cause: error }
    );
  }
}

async function inspectContainers(
  hostTransport: SandboxHostTransport,
  docker: string,
  containerIds: readonly string[],
  timeoutMs: number
): Promise<unknown[]> {
  try {
    const result = await hostTransport.runCommand(
      { executable: docker, args: ['inspect', ...containerIds] },
      { timeoutMs }
    );
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('docker inspect did not return a JSON array');
    }
    return parsed;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DevcontainerDiscoveryError(
      'docker-failed',
      `Failed to inspect Docker containers on the sandbox host: ${detail}`,
      { cause: error }
    );
  }
}

function matchDevcontainerCandidates(
  candidates: ReadonlyArray<{
    info: DevcontainerInfo;
    hasDevcontainerLabel: boolean;
  }>,
  decodedAuthority: DecodedDevContainerAuthority | undefined,
  workspacePath: string | undefined
): DevcontainerInfo[] {
  // 1. Exact container name match from `attached-container+<hex>` or authority JSON.
  if (decodedAuthority?.containerName) {
    const byName = candidates
      .filter((c) => c.info.containerName === decodedAuthority.containerName)
      .map((c) => c.info);
    if (byName.length > 0) {
      return byName;
    }
  }

  // 2. Exact `devcontainer.local_folder` match from `dev-container+<hex>` hostPath.
  if (decodedAuthority?.hostPath) {
    const targetHostPath = normalizePathForComparison(decodedAuthority.hostPath);
    let byHostPath = candidates
      .filter(
        (c) => normalizePathForComparison(c.info.localFolder) === targetHostPath
      )
      .map((c) => c.info);

    // Narrow multi-service Compose devcontainers by configFile, then workspace path.
    if (byHostPath.length > 1 && decodedAuthority.configFile) {
      const targetConfig = normalizePathForComparison(
        decodedAuthority.configFile
      );
      const byConfig = byHostPath.filter(
        (info) =>
          info.configFile &&
          normalizePathForComparison(info.configFile) === targetConfig
      );
      if (byConfig.length > 0) {
        byHostPath = byConfig;
      }
    }

    if (byHostPath.length > 1 && workspacePath) {
      const byWorkspace = byHostPath.filter(
        (info) =>
          normalizePosixPath(info.containerWorkspace) === workspacePath
      );
      if (byWorkspace.length > 0) {
        byHostPath = byWorkspace;
      }
    }

    if (byHostPath.length > 0) {
      return byHostPath;
    }
  }

  // 3. Fallback: match labeled devcontainers whose container workspace matches
  // the open VS Code workspace path.
  if (workspacePath) {
    const labeledByWorkspace = candidates
      .filter(
        (c) =>
          c.hasDevcontainerLabel &&
          normalizePosixPath(c.info.containerWorkspace) === workspacePath
      )
      .map((c) => c.info);
    if (labeledByWorkspace.length > 0) {
      return labeledByWorkspace;
    }

    // 4. Last resort for unlabeled `attached-container` windows: containers
    // with a bind mount matching the open workspace path.
    const unlabeledByWorkspace = candidates
      .filter(
        (c) => normalizePosixPath(c.info.containerWorkspace) === workspacePath
      )
      .map((c) => c.info);
    if (unlabeledByWorkspace.length > 0) {
      return unlabeledByWorkspace;
    }
  }

  return [];
}

interface DockerBindMount {
  readonly type: string;
  readonly source: string;
  readonly destination: string;
}

function parseDockerMounts(raw: unknown): DockerBindMount[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const mounts: DockerBindMount[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const type = firstNonEmptyString(record?.Type);
    const source = firstNonEmptyString(record?.Source);
    const destination = normalizePosixPath(
      firstNonEmptyString(record?.Destination)
    );
    if (type && source && destination) {
      mounts.push({ type, source, destination });
    }
  }
  return mounts;
}

function findWorkspaceMount(
  mounts: readonly DockerBindMount[],
  labeledLocalFolder: string | undefined,
  workspacePathHint: string | undefined
): DockerBindMount | undefined {
  const bindMounts = mounts.filter(
    (mount) => mount.type === 'bind' && mount.destination !== DOCKER_SOCK_PATH
  );

  if (labeledLocalFolder) {
    const normalizedLocal = normalizePathForComparison(labeledLocalFolder);
    const exactSource = bindMounts.find(
      (mount) => normalizePathForComparison(mount.source) === normalizedLocal
    );
    if (exactSource) {
      return exactSource;
    }

    // Handle sub-path mounts (e.g. a parent repo root mounted into /workspaces).
    const parentSource = bindMounts
      .filter((mount) =>
        isPosixSubpath(normalizedLocal, normalizePathForComparison(mount.source))
      )
      .sort((a, b) => b.source.length - a.source.length)[0];
    if (parentSource) {
      return parentSource;
    }
  }

  if (workspacePathHint) {
    return bindMounts
      .filter((mount) => isPosixSubpath(workspacePathHint, mount.destination))
      .sort((a, b) => b.destination.length - a.destination.length)[0];
  }

  return undefined;
}

function resolveContainerWorkspace(
  workspaceMount: DockerBindMount | undefined,
  localFolder: string,
  metadataWorkspaceFolder: string | undefined,
  workspacePathHint: string | undefined,
  workingDir: string | undefined
): string {
  if (workspaceMount) {
    const normalizedLocal = normalizePathForComparison(localFolder);
    const normalizedSource = normalizePathForComparison(workspaceMount.source);
    if (normalizedLocal === normalizedSource) {
      return workspaceMount.destination;
    }
    if (isPosixSubpath(normalizedLocal, normalizedSource)) {
      const rel = path.posix.relative(normalizedSource, normalizedLocal);
      return path.posix.join(workspaceMount.destination, rel);
    }
  }

  return (
    normalizePosixPath(metadataWorkspaceFolder) ??
    workspacePathHint ??
    normalizePosixPath(workingDir) ??
    '/'
  );
}

function parseDevcontainerMetadata(raw: string | undefined): {
  remoteUser?: string;
  workspaceFolder?: string;
} {
  if (!raw?.trim()) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    let remoteUser: string | undefined;
    let workspaceFolder: string | undefined;

    for (const entry of entries) {
      const record = asRecord(entry);
      if (!record) {
        continue;
      }
      const user = firstNonEmptyString(record.remoteUser);
      if (user) {
        remoteUser = user;
      }
      const folder = firstNonEmptyString(record.workspaceFolder);
      if (folder) {
        workspaceFolder = folder;
      }
    }

    return {
      ...(remoteUser ? { remoteUser } : {}),
      ...(workspaceFolder ? { workspaceFolder } : {})
    };
  } catch {
    return {};
  }
}

function resolveRemoteUser(
  metadataRemoteUser: string | undefined,
  configUser: string | undefined,
  localEnv: NodeJS.ProcessEnv = process.env
): string {
  const expanded = expandLocalEnvTemplate(metadataRemoteUser, localEnv);
  if (expanded && !expanded.includes('${')) {
    return expanded;
  }
  if (configUser) {
    // Docker Config.User may be `user:group`; extract the user part.
    const userPart = configUser.split(':')[0]?.trim();
    if (userPart) {
      return userPart;
    }
  }
  return 'root';
}

/**
 * Expands devcontainer `${localEnv:VAR}` and `${localEnv:VAR:default}`
 * placeholders using `localEnv`. Unresolved variables without defaults are
 * left intact so callers can detect and fall back to Docker's `Config.User`.
 */
function expandLocalEnvTemplate(
  value: string | undefined,
  localEnv: NodeJS.ProcessEnv
): string | undefined {
  if (!value) {
    return undefined;
  }
  const expanded = value.replace(
    /\$\{localEnv:([^:}]+)(?::([^}]*))?\}/g,
    (match, name: string, fallback: string | undefined) => {
      const envValue = localEnv[name];
      if (envValue !== undefined && envValue !== '') {
        return envValue;
      }
      return fallback !== undefined ? fallback : match;
    }
  );
  return expanded.trim() || undefined;
}

function extractConfigFilePath(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  const record = asRecord(value);
  return firstNonEmptyString(record?.path, record?.fsPath);
}

function normalizePosixPath(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const normalized = path.posix.normalize(value.trim());
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function normalizePathForComparison(value: string): string {
  const unified = value.trim().replace(/\\/g, '/');
  if (unified.length > 1 && unified.endsWith('/')) {
    return unified.slice(0, -1);
  }
  return unified;
}

function isPosixSubpath(candidate: string, parent: string): boolean {
  if (candidate === parent) {
    return true;
  }
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return candidate.startsWith(prefix);
}

function stripLeadingSlash(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.startsWith('/') ? value.slice(1) : value;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStringMap(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    if (typeof val === 'string') {
      result[key] = val;
    }
  }
  return result;
}
