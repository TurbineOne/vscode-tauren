/**
 * Per-sandbox `sbx mcp` lifecycle bridge for Tauren's `devcontainer_bash` MCP
 * server.
 *
 * When a devcontainer workspace is active and `tauren.devcontainer.enableBashMcp`
 * is enabled, this bridge stages `out/devcontainerMcp.js` onto the sandbox host
 * (a no-op locally; versioned atomic upload over OpenSSH for Remote - SSH),
 * registers a sandbox-scoped MCP server named `tauren-dc-<sandboxName>` with
 * `sbx mcp add`, and attaches it to the active sandbox with `sbx mcp load`
 * before Pi initializes so `devcontainer_bash` is immediately available without
 * a manual `/reload`.
 *
 * Cross-sandbox isolation: the target `devcontainer.local_folder` is fixed in
 * `--args` on the sandbox host rather than accepted as a tool parameter, so an
 * agent in one sandbox can never target another repository's devcontainer.
 */

import * as path from 'node:path';
import type { SandboxHostTransport } from '../sbx/hostTransport';
import type { CommandOptions } from '../sbx/process';
import { stageDevcontainerMcpScript } from '../sbx/remoteAssetStaging';
import type { DevcontainerInfo } from './discovery';

const MCP_SERVER_NAME_PREFIX = 'tauren-dc-';

export interface DevcontainerMcpBridgeOptions {
  /** Active `sbx` sandbox name (used to scope the registration name). */
  readonly sandboxName: string;
  /** Extension directory containing `out/devcontainerMcp.js`. */
  readonly extensionDirectory: string;
  /** Extension version used for `~/.tauren/runtime/<version>/` staging. */
  readonly extensionVersion: string;
  /** Discovered devcontainer metadata for the active workspace. */
  readonly devcontainer: DevcontainerInfo;
  /** Sandbox host transport (local or Remote - SSH). */
  readonly hostTransport: SandboxHostTransport;
  /** Whether `tauren.devcontainer.enableBashMcp` is enabled. */
  readonly enabled: boolean;
  /** Optional relative (or under-$HOME) cache directories for `bwrap`. */
  readonly cacheDirs: readonly string[];
  /** Maximum runtime in seconds for a single `devcontainer_bash` invocation. */
  readonly commandTimeoutSeconds: number;
  /** `sbx` CLI executable name (defaults to `'sbx'`). */
  readonly sbxExecutable?: string;
  /** Node executable name on the sandbox host (defaults to `'node'`). */
  readonly nodeExecutable?: string;
  /** Optional diagnostic callback for lifecycle logging. */
  readonly onDiagnostic?: (message: string) => void;
}

export interface DevcontainerMcpAttachResult {
  readonly attached: boolean;
  readonly serverName: string;
  readonly scriptPath?: string;
  readonly staged: boolean;
}

/**
 * Returns the deterministic, per-sandbox `sbx mcp` server registration name.
 */
export function getDevcontainerMcpServerName(sandboxName: string): string {
  const sanitized = sandboxName.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!sanitized) {
    throw new Error('Cannot derive devcontainer MCP server name from empty sandbox name.');
  }
  return `${MCP_SERVER_NAME_PREFIX}${sanitized}`;
}

/**
 * Builds the argument vector for `sbx mcp add <name> --command node --args ...`.
 */
export function buildSbxMcpAddArgs(options: {
  serverName: string;
  nodeExecutable?: string;
  scriptPath: string;
  localFolder: string;
  containerWorkspace?: string;
  containerName?: string;
  cacheDirs?: readonly string[];
  commandTimeoutSeconds: number;
}): string[] {
  const nodeExe = options.nodeExecutable ?? 'node';
  const serverArgs: string[] = [
    options.scriptPath,
    '--local-folder',
    options.localFolder
  ];

  if (options.containerWorkspace) {
    serverArgs.push('--container-workspace', options.containerWorkspace);
  }
  if (options.containerName) {
    serverArgs.push('--container-name', options.containerName);
  }
  for (const cacheDir of options.cacheDirs ?? []) {
    if (cacheDir.trim()) {
      serverArgs.push('--cache-dir', cacheDir.trim());
    }
  }
  serverArgs.push('--timeout-seconds', String(options.commandTimeoutSeconds));

  const args: string[] = [
    'mcp',
    'add',
    options.serverName,
    '--command',
    nodeExe
  ];
  for (const arg of serverArgs) {
    args.push('--args', arg);
  }
  return args;
}

/**
 * Builds the argument vector for `sbx mcp load <name> --sandbox <sandbox>`.
 */
export function buildSbxMcpLoadArgs(
  serverName: string,
  sandboxName: string
): string[] {
  return ['mcp', 'load', serverName, '--sandbox', sandboxName];
}

/**
 * Builds the argument vector for `sbx mcp unload <name> --sandbox <sandbox>`.
 */
export function buildSbxMcpUnloadArgs(
  serverName: string,
  sandboxName: string
): string[] {
  return ['mcp', 'unload', serverName, '--sandbox', sandboxName];
}

/**
 * Builds the argument vector for `sbx mcp rm --force <name>`.
 */
export function buildSbxMcpRmArgs(serverName: string): string[] {
  return ['mcp', 'rm', '--force', serverName];
}

/**
 * Manages staging, idempotent registration, loading, and teardown of a
 * per-sandbox `tauren-dc-<sandboxName>` MCP server over `SandboxHostTransport`.
 */
export class DevcontainerMcpBridge {
  public readonly serverName: string;
  private readonly sbxExecutable: string;
  private attached = false;
  private disposed = false;

  public constructor(private readonly options: DevcontainerMcpBridgeOptions) {
    this.serverName = getDevcontainerMcpServerName(options.sandboxName);
    this.sbxExecutable = options.sbxExecutable ?? 'sbx';
  }

  public isAttached(): boolean {
    return this.attached && !this.disposed;
  }

  /**
   * Stages `out/devcontainerMcp.js` (if remote), clears any stale registration
   * left behind by an earlier crash, registers `tauren-dc-<sandboxName>`, and
   * loads it into the active sandbox.
   */
  public async attach(
    commandOptions?: CommandOptions
  ): Promise<DevcontainerMcpAttachResult> {
    if (!this.options.enabled) {
      return {
        attached: false,
        serverName: this.serverName,
        staged: false
      };
    }

    const localScriptPath = path.join(
      this.options.extensionDirectory,
      'out',
      'devcontainerMcp.js'
    );
    const staged = await stageDevcontainerMcpScript({
      localScriptPath,
      version: this.options.extensionVersion,
      hostTransport: this.options.hostTransport,
      commandOptions
    });

    // Idempotently remove any stale registration from an earlier crashed window
    // before adding the fresh server entry.
    await this.cleanupBestEffort(commandOptions);

    const addArgs = buildSbxMcpAddArgs({
      serverName: this.serverName,
      nodeExecutable: this.options.nodeExecutable,
      scriptPath: staged.scriptPath,
      localFolder: this.options.devcontainer.localFolder,
      containerWorkspace: this.options.devcontainer.containerWorkspace,
      containerName: this.options.devcontainer.containerName,
      cacheDirs: this.options.cacheDirs,
      commandTimeoutSeconds: this.options.commandTimeoutSeconds
    });

    await this.options.hostTransport.runCommand(
      { executable: this.sbxExecutable, args: addArgs },
      commandOptions
    );

    try {
      await this.options.hostTransport.runCommand(
        {
          executable: this.sbxExecutable,
          args: buildSbxMcpLoadArgs(this.serverName, this.options.sandboxName)
        },
        commandOptions
      );
    } catch (error) {
      // Do not leave an orphaned `sbx mcp add` entry if `load` fails.
      await this.cleanupBestEffort(commandOptions);
      throw error;
    }

    this.attached = true;
    this.disposed = false;
    this.options.onDiagnostic?.(
      `Attached devcontainer MCP bridge "${this.serverName}" to sandbox "${this.options.sandboxName}".`
    );

    return {
      attached: true,
      serverName: this.serverName,
      scriptPath: staged.scriptPath,
      staged: staged.staged
    };
  }

  /**
   * Unloads and removes the per-sandbox MCP registration. Safe to call
   * multiple times and a no-op if the bridge was never attached.
   */
  public async dispose(commandOptions?: CommandOptions): Promise<void> {
    if (!this.attached || this.disposed) {
      return;
    }
    this.disposed = true;
    this.attached = false;
    await this.cleanupBestEffort(commandOptions);
  }

  private async cleanupBestEffort(
    commandOptions?: CommandOptions
  ): Promise<void> {
    await this.options.hostTransport
      .runCommand(
        {
          executable: this.sbxExecutable,
          args: buildSbxMcpUnloadArgs(this.serverName, this.options.sandboxName)
        },
        commandOptions
      )
      .catch(() => undefined);

    await this.options.hostTransport
      .runCommand(
        {
          executable: this.sbxExecutable,
          args: buildSbxMcpRmArgs(this.serverName)
        },
        commandOptions
      )
      .catch(() => undefined);
  }
}
