/**
 * Core logic for Tauren's standalone `devcontainer_bash` stdio MCP server.
 *
 * This module has zero `vscode` dependencies so `src/devcontainer/mcpServer.ts`
 * can be bundled into a single self-contained Node.js file (`out/devcontainerMcp.js`)
 * that runs directly on either the local machine or a Remote - SSH Linux host
 * when spawned by `sbx-gateway`.
 *
 * Security model:
 * - The target host workspace (`--local-folder`) is fixed on the host via CLI
 *   flags, never passed as a tool argument, enforcing cross-sandbox isolation.
 * - On every tool call, the server re-runs `discoverDevcontainer` from
 *   `src/devcontainer/discovery.ts` (using `LocalSandboxHostTransport`, since
 *   this server runs on the sandbox host) so devcontainer rebuilds resolve the
 *   new container ID automatically without duplicating discovery logic.
 * - Every command executes via `docker exec -u <remoteUser> -i <containerId> bwrap ...`
 *   with `shell: false`, masking `/dev`, `$HOME`, and `/var/run/docker.sock`,
 *   binding only the container workspace and explicitly configured `cacheDirs`,
 *   dropping all capabilities (`--cap-drop ALL`), and failing closed if `bwrap`
 *   is missing or blocked.
 */

import { spawn } from 'node:child_process';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type * as vscode from 'vscode';
import { LocalSandboxHostTransport } from '../sbx/hostTransport';
import {
  discoverDevcontainer,
  RemoteName,
  type DevcontainerInfo
} from './discovery';

export const DEVCONTAINER_BASH_TOOL_NAME = 'devcontainer_bash';
export const DEFAULT_MAX_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const DEVCONTAINER_BASH_TOOL_DESCRIPTION =
  "Run a bash command inside this project's VS Code devcontainer using the " +
  "project's installed build toolchain, compilers, language runtimes, and " +
  'Docker Compose sidecar services. Use this tool instead of `bash` for ' +
  'project builds, tests, linters, code generation, and commands that depend ' +
  'on devcontainer packages or Compose services. Commands start in the ' +
  'project workspace directory inside the container and run in a restricted ' +
  'sandbox: the workspace and configured build caches are writable, while ' +
  'the container root filesystem is read-only and `$HOME` secrets, ' +
  '`/var/run/docker.sock`, and `sudo` are unavailable.';

export interface DevcontainerMcpConfig {
  /** Host workspace path matching `devcontainer.local_folder` or a bind mount source. */
  readonly localFolder: string;
  /** Optional relative (or under-$HOME) cache directories to bind read-write. */
  readonly cacheDirs: readonly string[];
  /** Upper bound for a single command invocation in seconds. */
  readonly maxTimeoutSeconds: number;
  /** Maximum output bytes retained before tail truncation (default 64 KiB). */
  readonly maxOutputBytes: number;
  /** Docker CLI executable (defaults to `'docker'`). */
  readonly dockerExecutable: string;
  /** Optional container workspace override when a repo mounts a subfolder. */
  readonly containerWorkspace?: string;
  /** Optional container name fallback for unlabeled `attached-container` windows. */
  readonly containerName?: string;
}

export interface DevcontainerBashArgs {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutSeconds?: number;
  readonly disableTruncation?: boolean;
}

export interface DevcontainerBashResult {
  readonly text: string;
  readonly isError: boolean;
}

export interface BwrapExecOptions {
  readonly containerId: string;
  readonly remoteUser: string;
  readonly userHome: string;
  /** Numeric UID of `remoteUser` inside the container (used with `setpriv`). */
  readonly uid?: number;
  /** Numeric GID of `remoteUser` inside the container (used with `setpriv`). */
  readonly gid?: number;
  readonly containerWorkspace: string;
  readonly cwd: string;
  readonly hasDockerSock: boolean;
  /** Canonical path of the mounted Docker socket (e.g. `/run/docker.sock` when `/var/run` is a symlink). */
  readonly dockerSockPath?: string;
  readonly existingCacheDirs: readonly string[];
  readonly command: string;
}

/**
 * Parses CLI arguments passed to `devcontainerMcp.js` by `sbx mcp add --args`.
 */
export function parseMcpServerArgs(argv: readonly string[]): DevcontainerMcpConfig {
  let localFolder = '';
  const cacheDirs: string[] = [];
  let maxTimeoutSeconds = DEFAULT_MAX_TIMEOUT_SECONDS;
  let maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;
  let dockerExecutable = 'docker';
  let containerWorkspace: string | undefined;
  let containerName: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--local-folder':
        if (!next) throw new Error('--local-folder requires a value');
        localFolder = next;
        i += 1;
        break;
      case '--cache-dir':
        if (!next) throw new Error('--cache-dir requires a value');
        cacheDirs.push(next);
        i += 1;
        break;
      case '--timeout-seconds': {
        if (!next) throw new Error('--timeout-seconds requires a value');
        const parsed = Number(next);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --timeout-seconds value: ${next}`);
        }
        maxTimeoutSeconds = Math.floor(parsed);
        i += 1;
        break;
      }
      case '--max-output-bytes': {
        if (!next) throw new Error('--max-output-bytes requires a value');
        const parsed = Number(next);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --max-output-bytes value: ${next}`);
        }
        maxOutputBytes = Math.floor(parsed);
        i += 1;
        break;
      }
      case '--docker':
        if (!next) throw new Error('--docker requires a value');
        dockerExecutable = next;
        i += 1;
        break;
      case '--container-workspace':
        if (!next) throw new Error('--container-workspace requires a value');
        containerWorkspace = next;
        i += 1;
        break;
      case '--container-name':
        if (!next) throw new Error('--container-name requires a value');
        containerName = next.startsWith('/') ? next.slice(1) : next;
        i += 1;
        break;
      default:
        throw new Error(`Unknown devcontainer MCP flag: ${flag}`);
    }
  }

  if (!localFolder.trim()) {
    throw new Error('Missing required --local-folder argument');
  }

  return {
    localFolder: localFolder.trim(),
    cacheDirs,
    maxTimeoutSeconds,
    maxOutputBytes,
    dockerExecutable,
    ...(containerWorkspace ? { containerWorkspace } : {}),
    ...(containerName ? { containerName } : {})
  };
}

/**
 * Validates and resolves a configured `cacheDir` entry against the container
 * user's `$HOME` directory.
 *
 * Accepts:
 * - Relative paths such as `"go"`, `".cache/go-build"`, or `".npm"`
 * - Tilde-prefixed paths such as `"~/go"` or `"~/.cache/go-build"`
 * - Absolute paths strictly inside `userHome` (e.g. `"/home/dev/go"`)
 *
 * Rejects empty strings, NUL bytes, `".."` path traversal, `$HOME` itself,
 * and any absolute path outside `userHome`.
 */
export function validateCacheDir(cacheDir: string, userHome: string): string {
  if (!cacheDir || cacheDir.includes('\0')) {
    throw new Error(
      `Invalid cacheDir "${cacheDir}": must be a non-empty path without NUL bytes.`
    );
  }

  const normalizedHome = stripTrailingSlash(path.posix.normalize(userHome));
  if (!normalizedHome.startsWith('/') || normalizedHome === '/') {
    throw new Error(`Invalid container user home directory: "${userHome}".`);
  }

  const trimmed = cacheDir.trim();
  if (!trimmed) {
    throw new Error('Invalid cacheDir: must not be blank.');
  }

  // Reject any explicit `..` segment before normalization so attempts like
  // `go/../../.ssh` fail immediately even if they might otherwise look benign.
  const rawSegments = trimmed.replace(/^~\/?/, '').split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new Error(
      `Invalid cacheDir "${cacheDir}": path traversal ("..") is not allowed.`
    );
  }

  let candidate: string;
  if (trimmed === '~' || trimmed === '~/') {
    throw new Error(
      `Invalid cacheDir "${cacheDir}": mounting the entire $HOME directory is not allowed.`
    );
  } else if (trimmed.startsWith('~/')) {
    candidate = path.posix.join(normalizedHome, trimmed.slice(2));
  } else if (trimmed.startsWith('/')) {
    candidate = path.posix.normalize(trimmed);
  } else {
    candidate = path.posix.join(normalizedHome, trimmed);
  }

  candidate = stripTrailingSlash(candidate);
  const relativeToHome = path.posix.relative(normalizedHome, candidate);
  if (
    !relativeToHome ||
    relativeToHome === '.' ||
    relativeToHome.startsWith('..') ||
    path.posix.isAbsolute(relativeToHome)
  ) {
    throw new Error(
      `Invalid cacheDir "${cacheDir}": path must stay strictly inside "${normalizedHome}".`
    );
  }

  return candidate;
}

/**
 * Resolves the optional `cwd` tool parameter against `containerWorkspace`,
 * rejecting `".."` traversal and absolute paths outside the workspace root.
 */
export function resolveToolCwd(
  containerWorkspace: string,
  requestedCwd: string | undefined
): string {
  const normalizedWorkspace = stripTrailingSlash(
    path.posix.normalize(containerWorkspace)
  );
  if (!requestedCwd || !requestedCwd.trim()) {
    return normalizedWorkspace;
  }

  const trimmed = requestedCwd.trim();
  if (trimmed.includes('\0')) {
    throw new Error('Invalid cwd: must not contain NUL bytes.');
  }

  const candidate = stripTrailingSlash(
    trimmed.startsWith('/')
      ? path.posix.normalize(trimmed)
      : path.posix.resolve(normalizedWorkspace, trimmed)
  );

  const relative = path.posix.relative(normalizedWorkspace, candidate);
  if (relative.startsWith('..') || path.posix.isAbsolute(relative)) {
    throw new Error(
      `Invalid cwd "${requestedCwd}": must stay inside the container workspace "${normalizedWorkspace}".`
    );
  }

  return candidate;
}

/**
 * Constructs the exact `docker exec ... bwrap ...` argument vector directly
 * (intended for `spawn(docker, args, { shell: false })`).
 *
 * When targeting a non-root `remoteUser` (`uid > 0`), `bwrap` runs as container
 * `root` to set up the private mount namespace without requiring unprivileged
 * user namespaces (which Ubuntu 24.04 blocks by default via AppArmor
 * `apparmor_restrict_unprivileged_userns=1`), and immediately hands off to
 * `setpriv` to drop to `uid:gid`, clear supplementary groups, drop all
 * capabilities, and enable `PR_SET_NO_NEW_PRIVS` before exec'ing `bash`.
 */
export function buildBwrapExecArgs(options: BwrapExecOptions): string[] {
  const normalizedHome = stripTrailingSlash(
    path.posix.normalize(options.userHome)
  );
  const normalizedWorkspace = stripTrailingSlash(
    path.posix.normalize(options.containerWorkspace)
  );
  const normalizedCwd = stripTrailingSlash(path.posix.normalize(options.cwd));
  const dropPrivsWithSetpriv =
    typeof options.uid === 'number' &&
    options.uid > 0 &&
    typeof options.gid === 'number';

  const args: string[] = [
    'exec',
    '-u',
    dropPrivsWithSetpriv ? 'root' : options.remoteUser,
    '-i',
    options.containerId,
    'bwrap',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    normalizedHome
  ];

  if (options.hasDockerSock) {
    const sockPath = options.dockerSockPath || '/var/run/docker.sock';
    args.push('--ro-bind', '/dev/null', sockPath);
  }

  args.push('--bind', normalizedWorkspace, normalizedWorkspace);

  for (const cacheDir of options.existingCacheDirs) {
    const validated = validateCacheDir(cacheDir, normalizedHome);
    args.push('--bind', validated, validated);
  }

  args.push('--chdir', normalizedCwd);

  if (dropPrivsWithSetpriv) {
    args.push(
      '--die-with-parent',
      '--new-session',
      '--',
      'setpriv',
      '--reuid',
      String(options.uid),
      '--regid',
      String(options.gid),
      '--clear-groups',
      '--inh-caps',
      '-all',
      '--ambient-caps',
      '-all',
      '--bounding-set',
      '-all',
      '--no-new-privs',
      '--',
      'env',
      `HOME=${normalizedHome}`,
      `USER=${options.remoteUser}`,
      'bash',
      '-lc',
      options.command
    );
  } else {
    args.push(
      '--cap-drop',
      'ALL',
      '--die-with-parent',
      '--new-session',
      '--',
      'bash',
      '-lc',
      options.command
    );
  }

  return args;
}

/**
 * Truncates combined command output to the last `maxBytes` bytes (preserving
 * the tail where compiler and test errors appear) unless `disableTruncation`
 * is `true`.
 */
export function truncateOutputTail(
  output: string,
  maxBytes: number = DEFAULT_MAX_OUTPUT_BYTES,
  disableTruncation = false
): { text: string; truncated: boolean } {
  if (disableTruncation) {
    return { text: output, truncated: false };
  }

  const buffer = Buffer.from(output, 'utf8');
  if (buffer.length <= maxBytes) {
    return { text: output, truncated: false };
  }

  const omittedBytes = buffer.length - maxBytes;
  // Slice the tail and drop any leading incomplete UTF-8 continuation bytes.
  let start = omittedBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
    start += 1;
  }
  const tail = buffer.subarray(start).toString('utf8');
  const notice =
    `[Output truncated: omitted first ${omittedBytes} bytes; showing last ${buffer.length - start} bytes. ` +
    'Pass disableTruncation: true for complete output.]\n';

  return { text: `${notice}${tail}`, truncated: true };
}

/**
 * Classifies `bwrap` missing/blocked failures so the tool fails closed with an
 * actionable diagnostic instead of falling back to an unrestricted shell.
 */
export function classifyBwrapFailure(
  exitCode: number | null,
  stderr: string
): string | undefined {
  const lower = stderr.toLowerCase();

  if (
    lower.includes('executable file not found') ||
    lower.includes('exec: "bwrap"') ||
    lower.includes("exec: 'bwrap'") ||
    lower.includes('bwrap: not found') ||
    (exitCode === 127 && lower.includes('bwrap'))
  ) {
    return (
      'devcontainer_bash requires bubblewrap (`bwrap`) inside the devcontainer ' +
      'to isolate commands from $HOME secrets and /var/run/docker.sock, but ' +
      '`bwrap` is not installed. Install `bubblewrap` in your devcontainer image ' +
      '(for example, `apt-get update && apt-get install -y bubblewrap`).'
    );
  }

  if (
    lower.includes('bwrap:') &&
    (lower.includes('no permissions to create new namespace') ||
      lower.includes('setting up uid map') ||
      lower.includes('operation not permitted') ||
      lower.includes('unshare') ||
      lower.includes('creating new namespace failed'))
  ) {
    return (
      'devcontainer_bash failed closed because bubblewrap (`bwrap`) cannot ' +
      'create a user/mount namespace inside this devcontainer. Check the ' +
      'container security profile (AppArmor/seccomp or `privileged: true`). ' +
      `Details: ${stderr.trim()}`
    );
  }

  return undefined;
}

/**
 * Resolves the currently running container on the sandbox host by delegating
 * directly to `discoverDevcontainer` (the single source of truth for both
 * labeled `dev-container` and unlabeled `attached-container` matching).
 */
export async function resolveRunningContainer(
  config: Pick<
    DevcontainerMcpConfig,
    'localFolder' | 'dockerExecutable' | 'containerWorkspace' | 'containerName'
  >
): Promise<DevcontainerInfo> {
  const authorityPayload: Record<string, string> = {
    hostPath: config.localFolder,
    ...(config.containerName ? { containerName: `/${config.containerName}` } : {})
  };
  const hex = Buffer.from(JSON.stringify(authorityPayload), 'utf8').toString('hex');
  const workspacePath = config.containerWorkspace ?? '/';
  const workspaceUri = {
    scheme: 'vscode-remote',
    authority: `dev-container+${hex}`,
    path: workspacePath,
    fsPath: workspacePath
  } as unknown as vscode.Uri;

  const discovered = await discoverDevcontainer({
    workspaceUri,
    remoteName: RemoteName.DevContainer,
    hostTransport: new LocalSandboxHostTransport(),
    dockerExecutable: config.dockerExecutable
  });

  if (!discovered) {
    throw new Error(
      `No running devcontainer found for "${config.localFolder}". ` +
        'Ensure the devcontainer is running and retry.'
    );
  }

  return discovered;
}

/**
 * Queries `$HOME`, `uid`, `gid`, and checks which validated `cacheDirs` exist
 * inside the container as `remoteUser`.
 */
export async function probeContainerEnvironment(
  containerId: string,
  remoteUser: string,
  cacheDirs: readonly string[],
  dockerExecutable = 'docker',
  hasDockerSock = false
): Promise<{
  userHome: string;
  uid: number;
  gid: number;
  dockerSockPath?: string;
  existingCacheDirs: string[];
}> {
  const probeScript = hasDockerSock
    ? 'printf "%s\\n%s\\n%s\\n%s\\n" "$HOME" "$(id -u)" "$(id -g)" "$(readlink -f /var/run/docker.sock 2>/dev/null || printf /var/run/docker.sock)"'
    : 'printf "%s\\n%s\\n%s\\n" "$HOME" "$(id -u)" "$(id -g)"';
  const homeResult = await runProcess(
    dockerExecutable,
    ['exec', '-u', remoteUser, containerId, 'sh', '-c', probeScript],
    { timeoutMs: 10_000 }
  );
  const lines = homeResult.stdout.trim().split(/\r?\n/);
  const userHome = lines[0]?.trim() ?? '';
  const uid = Number(lines[1]?.trim());
  const gid = Number(lines[2]?.trim());
  const dockerSockPath = hasDockerSock
    ? lines[3]?.trim() || '/var/run/docker.sock'
    : undefined;
  if (
    homeResult.exitCode !== 0 ||
    !userHome ||
    !Number.isInteger(uid) ||
    !Number.isInteger(gid)
  ) {
    throw new Error(
      `Failed to resolve $HOME/uid/gid for user "${remoteUser}" in container "${containerId}": ${homeResult.stderr.trim()}`
    );
  }

  const validatedCacheDirs = cacheDirs.map((dir) =>
    validateCacheDir(dir, userHome)
  );

  if (validatedCacheDirs.length === 0) {
    return {
      userHome,
      uid,
      gid,
      ...(dockerSockPath ? { dockerSockPath } : {}),
      existingCacheDirs: []
    };
  }

  // Probe which validated cache directories exist inside the container so
  // missing optional caches do not cause `bwrap --bind` to fail.
  const probeResult = await runProcess(
    dockerExecutable,
    [
      'exec',
      '-u',
      remoteUser,
      containerId,
      'sh',
      '-c',
      'for d in "$@"; do if [ -d "$d" ]; then printf "%s\\n" "$d"; fi; done',
      'sh',
      ...validatedCacheDirs
    ],
    { timeoutMs: 10_000 }
  );

  if (probeResult.exitCode !== 0) {
    return {
      userHome,
      uid,
      gid,
      ...(dockerSockPath ? { dockerSockPath } : {}),
      existingCacheDirs: []
    };
  }

  const existingSet = new Set(
    probeResult.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  );

  return {
    userHome,
    uid,
    gid,
    ...(dockerSockPath ? { dockerSockPath } : {}),
    existingCacheDirs: validatedCacheDirs.filter((dir) => existingSet.has(dir))
  };
}

/**
 * Executes a single `devcontainer_bash` call against the live devcontainer.
 */
export async function executeDevcontainerBash(
  config: DevcontainerMcpConfig,
  args: DevcontainerBashArgs,
  signal?: AbortSignal
): Promise<DevcontainerBashResult> {
  if (!args.command || typeof args.command !== 'string') {
    return {
      isError: true,
      text: 'Invalid arguments: "command" must be a non-empty string.'
    };
  }

  let container: DevcontainerInfo;
  try {
    container = await resolveRunningContainer(config);
  } catch (error) {
    return {
      isError: true,
      text: error instanceof Error ? error.message : String(error)
    };
  }

  let cwd: string;
  let userHome: string;
  let uid: number;
  let gid: number;
  let dockerSockPath: string | undefined;
  let existingCacheDirs: string[];
  try {
    cwd = resolveToolCwd(container.containerWorkspace, args.cwd);
    const probed = await probeContainerEnvironment(
      container.containerId,
      container.remoteUser,
      config.cacheDirs,
      config.dockerExecutable,
      container.hasDockerSock
    );
    userHome = probed.userHome;
    uid = probed.uid;
    gid = probed.gid;
    dockerSockPath = probed.dockerSockPath;
    existingCacheDirs = probed.existingCacheDirs;
  } catch (error) {
    return {
      isError: true,
      text: error instanceof Error ? error.message : String(error)
    };
  }

  const requestedTimeout =
    typeof args.timeoutSeconds === 'number' &&
    Number.isFinite(args.timeoutSeconds) &&
    args.timeoutSeconds > 0
      ? args.timeoutSeconds
      : config.maxTimeoutSeconds;
  const effectiveTimeoutSeconds = Math.min(
    requestedTimeout,
    config.maxTimeoutSeconds
  );

  const dockerArgs = buildBwrapExecArgs({
    containerId: container.containerId,
    remoteUser: container.remoteUser,
    userHome,
    uid,
    gid,
    containerWorkspace: container.containerWorkspace,
    cwd,
    hasDockerSock: container.hasDockerSock,
    ...(dockerSockPath ? { dockerSockPath } : {}),
    existingCacheDirs,
    command: args.command
  });

  const runResult = await runProcess(config.dockerExecutable, dockerArgs, {
    timeoutMs: Math.round(effectiveTimeoutSeconds * 1000),
    signal
  });

  if (runResult.cancelled) {
    const partial = formatCombinedOutput(runResult.stdout, runResult.stderr);
    const { text } = truncateOutputTail(
      partial,
      config.maxOutputBytes,
      Boolean(args.disableTruncation)
    );
    return {
      isError: true,
      text: text ? `Command cancelled.\n\n${text}` : 'Command cancelled.'
    };
  }

  if (runResult.timedOut) {
    const partial = formatCombinedOutput(runResult.stdout, runResult.stderr);
    const { text } = truncateOutputTail(
      partial,
      config.maxOutputBytes,
      Boolean(args.disableTruncation)
    );
    return {
      isError: true,
      text: text
        ? `Command timed out after ${effectiveTimeoutSeconds}s.\n\n${text}`
        : `Command timed out after ${effectiveTimeoutSeconds}s.`
    };
  }

  const bwrapError = classifyBwrapFailure(runResult.exitCode, runResult.stderr);
  if (bwrapError) {
    return {
      isError: true,
      text: bwrapError
    };
  }

  const combined = formatCombinedOutput(runResult.stdout, runResult.stderr);
  const { text } = truncateOutputTail(
    combined,
    config.maxOutputBytes,
    Boolean(args.disableTruncation)
  );
  const exitCode = runResult.exitCode ?? 1;
  const header = `Exit code: ${exitCode}`;

  return {
    isError: exitCode !== 0,
    text: text ? `${header}\n\n${text}` : header
  };
}

interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
}

/**
 * Spawns a child process in its own process group (`detached: true`,
 * `shell: false`) so timeouts and cancellation terminate both `docker exec`
 * and its child `bwrap` session cleanly.
 */
export function runProcess(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: null,
        timedOut: false,
        cancelled: true
      });
      return;
    }

    const child = spawn(executable, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const terminateTree = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // Already exited.
          }
        }
        const forceTimer = setTimeout(() => {
          if (!settled && child.pid) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              try {
                child.kill('SIGKILL');
              } catch {
                // Already exited.
              }
            }
          }
        }, 1_500);
        forceTimer.unref();
      }
    };

    const onAbort = () => {
      cancelled = true;
      terminateTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateTree();
      }, options.timeoutMs);
      timer.unref();
    }

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const finish = (exitCode: number | null, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: errorMessage
          ? stderrText
            ? `${stderrText}\n${errorMessage}`
            : errorMessage
          : stderrText,
        exitCode,
        timedOut,
        cancelled
      });
    };

    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
  });
}

type ToolExecutor = (
  args: DevcontainerBashArgs,
  signal: AbortSignal
) => Promise<DevcontainerBashResult>;

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Lightweight newline-delimited JSON-RPC 2.0 MCP stdio server exposing
 * `devcontainer_bash` and supporting `notifications/cancelled`.
 */
export class DevcontainerMcpServer {
  private readonly inFlight = new Map<string | number, AbortController>();
  private buffer = '';

  public constructor(
    private readonly executeTool: ToolExecutor,
    private readonly output: Writable
  ) {}

  public attach(input: Readable): void {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (line) {
          void this.handleLine(line);
        }
        newlineIdx = this.buffer.indexOf('\n');
      }
    });
    input.on('end', () => {
      this.cancelAll();
    });
  }

  public cancelAll(): void {
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    this.inFlight.clear();
  }

  private async handleLine(line: string): Promise<void> {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.sendError(null, -32700, 'Parse error');
      return;
    }

    const { id, method, params } = message;
    if (!method) {
      return;
    }

    // Notifications (no `id`) do not expect a response.
    if (id === undefined || id === null) {
      if (method === 'notifications/cancelled') {
        const requestId = params?.requestId;
        if (typeof requestId === 'string' || typeof requestId === 'number') {
          this.inFlight.get(requestId)?.abort();
        }
      }
      return;
    }

    switch (method) {
      case 'initialize': {
        const clientVersion =
          typeof params?.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION;
        this.sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'tauren-devcontainer-mcp',
            version: '1.0.0'
          }
        });
        return;
      }

      case 'ping':
        this.sendResult(id, {});
        return;

      case 'tools/list':
        this.sendResult(id, {
          tools: [
            {
              name: DEVCONTAINER_BASH_TOOL_NAME,
              description: DEVCONTAINER_BASH_TOOL_DESCRIPTION,
              inputSchema: {
                type: 'object',
                properties: {
                  command: {
                    type: 'string',
                    description:
                      'Bash command string executed via `bash -lc` inside the devcontainer bwrap sandbox.'
                  },
                  cwd: {
                    type: 'string',
                    description:
                      'Optional subdirectory relative to the container workspace root.'
                  },
                  timeoutSeconds: {
                    type: 'number',
                    description:
                      'Optional maximum runtime in seconds, clamped to the host-configured maximum.'
                  },
                  disableTruncation: {
                    type: 'boolean',
                    default: false,
                    description:
                      'When true, returns complete command output without tail truncation.'
                  }
                },
                required: ['command']
              }
            }
          ]
        });
        return;

      case 'tools/call': {
        const name = params?.name;
        if (name !== DEVCONTAINER_BASH_TOOL_NAME) {
          this.sendError(id, -32602, `Unknown tool: ${String(name)}`);
          return;
        }
        const toolArgs = (params?.arguments ?? {}) as DevcontainerBashArgs;
        const controller = new AbortController();
        this.inFlight.set(id, controller);
        try {
          const result = await this.executeTool(toolArgs, controller.signal);
          this.sendResult(id, {
            content: [{ type: 'text', text: result.text }],
            isError: result.isError
          });
        } catch (error) {
          this.sendResult(id, {
            content: [
              {
                type: 'text',
                text: error instanceof Error ? error.message : String(error)
              }
            ],
            isError: true
          });
        } finally {
          this.inFlight.delete(id);
        }
        return;
      }

      default:
        this.sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  private sendResult(id: string | number, result: unknown): void {
    this.output.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  private sendError(
    id: string | number | null,
    code: number,
    message: string
  ): void {
    this.output.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`
    );
  }
}

function formatCombinedOutput(stdout: string, stderr: string): string {
  if (stdout && stderr) {
    return `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`;
  }
  return stdout || stderr;
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}
