/**
 * Host execution and filesystem abstraction for the sandbox host (the machine
 * where `pi-sbx`, `sbx`, Docker, and the session store reside).
 *
 * Local workspaces and local devcontainers use `LocalSandboxHostTransport`,
 * which calls local `child_process` and `node:fs/promises` directly.
 * Remote - SSH and Remote - SSH + devcontainer windows use
 * `SshSandboxHostTransport`, which runs finite commands, filesystem lookups,
 * asset staging, and nested `<sandbox>.sbx` SSH channels on the remote Linux
 * host via OpenSSH (`ssh -T -o BatchMode=yes <host> ...` with `shell: false`).
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import type { Readable } from 'node:stream';
import { quoteRemoteArgument } from '@tauren/shared/ssh/serverLaunch';
import {
  runHostCommand,
  SandboxLifecycleError,
  throwIfCancelled,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type HostCommand
} from './process';
import { buildSshArguments } from './sshTransport';

export interface HostFileStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
}

export interface SandboxSshSpawnSpec {
  /** Local executable to spawn (typically `'ssh'`). */
  executable: string;
  /** Literal argv vector passed with `shell: false`. */
  args: string[];
  /** Human-readable SSH target used in diagnostics. */
  destination: string;
}

export interface SandboxHostTransport {
  /** `'local'` for direct host execution, or `'ssh'` for a Remote - SSH host. */
  readonly kind: 'local' | 'ssh';
  /** Remote SSH host alias or hostname when `kind === 'ssh'`. */
  readonly sshHost?: string;
  /** Local SSH executable used when opening SSH connections. */
  readonly sshExecutable: string;
  /** Extra OpenSSH arguments (for example `['-F', tempConfig]` in tests). */
  readonly sshArgs: readonly string[];

  /** Executes a finite command on the sandbox host with literal argv. */
  runCommand(
    command: HostCommand,
    options?: CommandOptions
  ): Promise<CommandResult>;

  /** Executes a command on the sandbox host while piping `stdin` to it. */
  runCommandWithStdin(
    command: HostCommand,
    stdin: Buffer | Readable,
    options?: CommandOptions
  ): Promise<CommandResult>;

  /** Returns the sandbox host user's home directory as a POSIX path. */
  getHomeDirectory(options?: CommandOptions): Promise<string>;

  /** Resolves symlinks on the sandbox host (equivalent to `fs.realpath`). */
  realpath(targetPath: string, options?: CommandOptions): Promise<string>;

  /** Returns `lstat` metadata on the sandbox host, or `undefined` if ENOENT. */
  lstat(
    targetPath: string,
    options?: CommandOptions
  ): Promise<HostFileStat | undefined>;

  /** Returns `stat` metadata (following symlinks), or `undefined` if ENOENT. */
  stat(
    targetPath: string,
    options?: CommandOptions
  ): Promise<HostFileStat | undefined>;

  /** Creates a directory recursively on the sandbox host with mode `0700`. */
  mkdir(targetPath: string, options?: CommandOptions): Promise<void>;

  /** Lists entry names inside a directory on the sandbox host. */
  readdir(targetPath: string, options?: CommandOptions): Promise<string[]>;

  /** Reads a UTF-8 text file from the sandbox host. */
  readFile(targetPath: string, options?: CommandOptions): Promise<string>;

  /** Removes a file on the sandbox host. */
  rmFile(targetPath: string, options?: CommandOptions): Promise<void>;

  /**
   * Builds the local executable and argv to open an SSH channel to
   * `<sandboxName>.sbx` running `remoteCommand`.
   */
  buildSandboxSshSpawn(
    sandboxName: string,
    remoteCommand: string,
    connectTimeoutMs?: number
  ): SandboxSshSpawnSpec;
}

export interface LocalHostTransportOptions {
  /** Injectable command runner for tests (defaults to `runHostCommand`). */
  runCommand?: CommandRunner;
  /** Local SSH executable (defaults to `'ssh'`). */
  sshExecutable?: string;
  /** Extra OpenSSH prefix arguments (primarily for tests). */
  sshArgs?: string[];
  /** Override home directory (primarily for tests). */
  homeDirectory?: string;
}

export class LocalSandboxHostTransport implements SandboxHostTransport {
  public readonly kind = 'local' as const;
  public readonly sshHost = undefined;
  /** Local SSH executable passed to `spawn` when opening `<sandbox>.sbx`. */
  public readonly sshExecutable: string;
  /** Extra OpenSSH arguments forwarded before `<sandbox>.sbx`. */
  public readonly sshArgs: readonly string[];
  private readonly runner: CommandRunner;
  private readonly homeDirectoryOverride?: string;

  public constructor(options: LocalHostTransportOptions = {}) {
    this.runner = options.runCommand ?? runHostCommand;
    this.sshExecutable = options.sshExecutable ?? 'ssh';
    this.sshArgs = [...(options.sshArgs ?? [])];
    this.homeDirectoryOverride = options.homeDirectory;
  }

  public runCommand(
    command: HostCommand,
    options?: CommandOptions
  ): Promise<CommandResult> {
    return this.runner(command, options);
  }

  public runCommandWithStdin(
    command: HostCommand,
    stdin: Buffer | Readable,
    options?: CommandOptions
  ): Promise<CommandResult> {
    return runLocalCommandWithStdin(command, stdin, options);
  }

  public async getHomeDirectory(): Promise<string> {
    return this.homeDirectoryOverride ?? os.homedir();
  }

  public realpath(targetPath: string): Promise<string> {
    return fs.realpath(targetPath);
  }

  public async lstat(targetPath: string): Promise<HostFileStat | undefined> {
    try {
      const entry = await fs.lstat(targetPath);
      return toHostFileStat(entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public async stat(targetPath: string): Promise<HostFileStat | undefined> {
    try {
      const entry = await fs.stat(targetPath);
      return toHostFileStat(entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public async mkdir(targetPath: string): Promise<void> {
    await fs.mkdir(targetPath, { recursive: true, mode: 0o700 });
  }

  public readdir(targetPath: string): Promise<string[]> {
    return fs.readdir(targetPath);
  }

  public readFile(targetPath: string): Promise<string> {
    return fs.readFile(targetPath, 'utf8');
  }

  public async rmFile(targetPath: string): Promise<void> {
    await fs.rm(targetPath, { force: true });
  }

  public buildSandboxSshSpawn(
    sandboxName: string,
    remoteCommand: string,
    connectTimeoutMs = 10_000
  ): SandboxSshSpawnSpec {
    return {
      executable: this.sshExecutable,
      args: [
        ...this.sshArgs,
        ...buildSshArguments(sandboxName, remoteCommand, connectTimeoutMs)
      ],
      destination: `${sandboxName}.sbx`
    };
  }
}

export interface SshHostTransportOptions {
  /** Remote SSH host alias or hostname from `ssh-remote+<host>`. */
  sshHost: string;
  /** Local SSH executable (defaults to `'ssh'`). */
  sshExecutable?: string;
  /** Optional extra OpenSSH arguments (for example `['-F', tempConfig]`). */
  sshArgs?: string[];
  /** Injectable local command runner for unit tests. */
  runLocalCommand?: CommandRunner;
  /** SSH ConnectTimeout in milliseconds (defaults to `15_000`). */
  connectTimeoutMs?: number;
}

/**
 * Executes sandbox-host commands and filesystem operations on a Remote - SSH
 * Linux host over OpenSSH with `BatchMode=yes` and `shell: false`.
 */
export class SshSandboxHostTransport implements SandboxHostTransport {
  public readonly kind = 'ssh' as const;
  /** Remote SSH host alias or hostname from `options.sshHost`. */
  public readonly sshHost: string;
  /** Local SSH executable (defaults to `'ssh'`). */
  public readonly sshExecutable: string;
  /** Extra OpenSSH arguments passed before `sshHost` (e.g. `['-F', cfg]`). */
  public readonly sshArgs: readonly string[];
  private readonly runLocal: CommandRunner;
  private readonly connectTimeoutMs: number;
  private cachedHomeDirectory?: string;
  /**
   * Lazily resolved login `PATH` from the remote host (plus standard user bin
   * directories such as `~/.local/bin` and `/usr/local/bin`). `null` means the
   * probe already ran and fell back to the remote shell's default `PATH`.
   */
  private cachedRemotePath?: string | null;

  public constructor(options: SshHostTransportOptions) {
    const host = options.sshHost.trim();
    if (!host || host.startsWith('-') || /[\s\0]/.test(host)) {
      throw new Error(`Invalid Remote - SSH host: ${options.sshHost}`);
    }

    this.sshHost = host;
    this.sshExecutable = options.sshExecutable ?? 'ssh';
    this.sshArgs = [...(options.sshArgs ?? [])];
    this.runLocal = options.runLocalCommand ?? runHostCommand;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  }

  public async runCommand(
    command: HostCommand,
    options?: CommandOptions
  ): Promise<CommandResult> {
    const remotePath = await this.resolveRemotePath(options);
    const remoteScript = formatRemoteHostCommand(command, remotePath);
    const args = this.buildHostSshArgs(remoteScript, options?.timeoutMs);

    try {
      return await this.runLocal(
        { executable: this.sshExecutable, args },
        options
      );
    } catch (error) {
      throw this.wrapSshExitError(error);
    }
  }

  public async runCommandWithStdin(
    command: HostCommand,
    stdin: Buffer | Readable,
    options?: CommandOptions
  ): Promise<CommandResult> {
    const remotePath = await this.resolveRemotePath(options);
    const remoteScript = formatRemoteHostCommand(command, remotePath);
    const args = this.buildHostSshArgs(remoteScript, options?.timeoutMs);

    try {
      return await runLocalCommandWithStdin(
        { executable: this.sshExecutable, args },
        stdin,
        options
      );
    } catch (error) {
      throw this.wrapSshExitError(error);
    }
  }

  public async getHomeDirectory(options?: CommandOptions): Promise<string> {
    if (this.cachedHomeDirectory) {
      return this.cachedHomeDirectory;
    }

    const result = await this.runRawShell('printf "%s" "$HOME"', options);
    const home = result.stdout.trim();
    if (!home.startsWith('/')) {
      throw new SandboxLifecycleError(
        'ssh',
        `Remote host ${this.sshHost} returned an invalid home directory.`
      );
    }

    this.cachedHomeDirectory = home;
    return home;
  }

  public async realpath(
    targetPath: string,
    options?: CommandOptions
  ): Promise<string> {
    try {
      const result = await this.runCommand(
        { executable: 'realpath', args: ['-e', '--', targetPath] },
        options
      );
      const resolved = result.stdout.replace(/\r?\n$/, '');
      if (!resolved.startsWith('/')) {
        throw createErrnoError('ENOENT', `realpath failed for ${targetPath}`);
      }
      return resolved;
    } catch (error) {
      if (isRemoteNotFoundError(error)) {
        throw createErrnoError('ENOENT', `No such file or directory: ${targetPath}`);
      }
      throw error;
    }
  }

  public async lstat(
    targetPath: string,
    options?: CommandOptions
  ): Promise<HostFileStat | undefined> {
    return this.runRemoteStat(targetPath, false, options);
  }

  public async stat(
    targetPath: string,
    options?: CommandOptions
  ): Promise<HostFileStat | undefined> {
    return this.runRemoteStat(targetPath, true, options);
  }

  public async mkdir(
    targetPath: string,
    options?: CommandOptions
  ): Promise<void> {
    await this.runCommand(
      { executable: 'mkdir', args: ['-p', '-m', '700', '--', targetPath] },
      options
    );
  }

  public async readdir(
    targetPath: string,
    options?: CommandOptions
  ): Promise<string[]> {
    const result = await this.runCommand(
      { executable: 'ls', args: ['-1', '-A', '--', targetPath] },
      options
    );
    return result.stdout
      .split(/\r?\n/)
      .filter((entry) => entry.length > 0);
  }

  public async readFile(
    targetPath: string,
    options?: CommandOptions
  ): Promise<string> {
    const result = await this.runCommand(
      { executable: 'cat', args: ['--', targetPath] },
      { maxOutputBytes: 16 * 1024 * 1024, ...options }
    );
    return result.stdout;
  }

  public async rmFile(
    targetPath: string,
    options?: CommandOptions
  ): Promise<void> {
    await this.runCommand(
      { executable: 'rm', args: ['-f', '--', targetPath] },
      options
    );
  }

  public buildSandboxSshSpawn(
    sandboxName: string,
    remoteCommand: string,
    connectTimeoutMs = 10_000
  ): SandboxSshSpawnSpec {
    const innerArgv = [
      'ssh',
      ...buildSshArguments(sandboxName, remoteCommand, connectTimeoutMs)
    ];
    const nestedCommand = innerArgv.map(quoteRemoteArgument).join(' ');
    return {
      executable: this.sshExecutable,
      args: this.buildHostSshArgs(nestedCommand, connectTimeoutMs),
      destination: `${this.sshHost} -> ${sandboxName}.sbx`
    };
  }

  /**
   * Executes a pre-formatted POSIX shell snippet on the remote host. Used for
   * internal probes such as `$HOME` lookup where shell variable expansion is
   * intentional.
   */
  private async runRawShell(
    shellSnippet: string,
    options?: CommandOptions
  ): Promise<CommandResult> {
    const args = this.buildHostSshArgs(shellSnippet, options?.timeoutMs);
    try {
      return await this.runLocal(
        { executable: this.sshExecutable, args },
        options
      );
    } catch (error) {
      throw this.wrapSshExitError(error);
    }
  }

  /**
   * Probes the remote user's login-shell `PATH` once per transport instance.
   * Non-interactive SSH (`ssh -T host cmd`) skips `~/.zprofile` and
   * `~/.bash_profile`, which often hides `pi-sbx`, `sbx`, `node`, or `docker`.
   * Delimiters isolate `$PATH` from any login banner printed to stdout.
   */
  private async resolveRemotePath(
    options?: CommandOptions
  ): Promise<string | undefined> {
    if (this.cachedRemotePath !== undefined) {
      return this.cachedRemotePath ?? undefined;
    }

    const probe = [
      '"${SHELL:-/bin/sh}" -lc',
      '\'printf "__TAUREN_PATH_START__%s:%s/.local/bin:%s/bin:%s/.npm-global/bin:%s/.volta/bin:%s/.asdf/shims:%s/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin__TAUREN_PATH_END__" "$PATH" "$HOME" "$HOME" "$HOME" "$HOME" "$HOME" "$HOME"\'',
      '</dev/null 2>/dev/null'
    ].join(' ');

    try {
      const result = await this.runRawShell(probe, {
        timeoutMs: Math.min(options?.timeoutMs ?? 15_000, 15_000),
        signal: options?.signal
      });
      const parsed = extractDelimitedPath(result.stdout);
      this.cachedRemotePath = parsed ?? null;
      return parsed;
    } catch {
      this.cachedRemotePath = null;
      return undefined;
    }
  }

  /**
   * OpenSSH exits with status 255 for transport/authentication failures and
   * forwards the remote command's exit status (1–254) otherwise.
   */
  private wrapSshExitError(error: unknown): unknown {
    if (
      error instanceof SandboxLifecycleError &&
      error.kind === 'command' &&
      error.message.includes('failed (255)')
    ) {
      return new SandboxLifecycleError(
        'ssh',
        `Could not reach Remote - SSH host "${this.sshHost}" non-interactively over OpenSSH. ` +
          `Check Tailscale status and verify "ssh -o BatchMode=yes ${this.sshHost} true" ` +
          `from a local terminal. (${error.message})`,
        { cause: error }
      );
    }
    return error;
  }

  private async runRemoteStat(
    targetPath: string,
    followSymlinks: boolean,
    options?: CommandOptions
  ): Promise<HostFileStat | undefined> {
    const statArgs = followSymlinks
      ? ['-L', '-c', '%F|%s|%Y', '--', targetPath]
      : ['-c', '%F|%s|%Y', '--', targetPath];
    try {
      const result = await this.runCommand(
        { executable: 'stat', args: statArgs },
        options
      );
      return parseLinuxStatOutput(result.stdout.trim());
    } catch (error) {
      if (isRemoteNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private buildHostSshArgs(
    remoteShellCommand: string,
    timeoutMs?: number
  ): string[] {
    const connectSeconds = Math.max(
      1,
      Math.ceil((timeoutMs ?? this.connectTimeoutMs) / 1000)
    );
    return [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${connectSeconds}`,
      ...this.sshArgs,
      this.sshHost,
      remoteShellCommand
    ];
  }
}

/**
 * Formats a literal `HostCommand` into a POSIX-quoted remote shell command
 * string so spaces, quotes, and shell metacharacters are never interpreted.
 * When `envPath` is provided, exports `PATH` before executing the command.
 */
export function formatRemoteHostCommand(
  command: HostCommand,
  envPath?: string
): string {
  const argv = [command.executable, ...command.args]
    .map(quoteRemoteArgument)
    .join(' ');
  const pathPrefix = envPath
    ? `PATH=${quoteRemoteArgument(envPath)}; export PATH; `
    : '';
  if (command.cwd) {
    return `${pathPrefix}cd ${quoteRemoteArgument(command.cwd)} && exec ${argv}`;
  }
  return `${pathPrefix}${argv}`;
}

function extractDelimitedPath(stdout: string): string | undefined {
  const match = /__TAUREN_PATH_START__([\s\S]*?)__TAUREN_PATH_END__/.exec(
    stdout
  );
  if (!match) {
    return undefined;
  }
  const seen = new Set<string>();
  const segments: string[] = [];
  for (const raw of match[1].split(':')) {
    const segment = raw.trim();
    if (!segment || seen.has(segment)) {
      continue;
    }
    seen.add(segment);
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join(':') : undefined;
}

function toHostFileStat(
  stats: Awaited<ReturnType<typeof fs.lstat>>
): HostFileStat {
  return {
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    isSymbolicLink: stats.isSymbolicLink(),
    size: Number(stats.size),
    mtimeMs: Number(stats.mtimeMs)
  };
}

function parseLinuxStatOutput(output: string): HostFileStat {
  const [fileType, sizeStr, mtimeSecStr] = output.split('|');
  const lowerType = (fileType ?? '').toLowerCase();
  const size = Number(sizeStr ?? 0);
  const mtimeSec = Number(mtimeSecStr ?? 0);
  return {
    isFile: lowerType.includes('regular'),
    isDirectory: lowerType === 'directory',
    isSymbolicLink: lowerType.includes('symbolic link'),
    size: Number.isFinite(size) ? size : 0,
    mtimeMs: Number.isFinite(mtimeSec) ? mtimeSec * 1000 : 0
  };
}

function isRemoteNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such file or directory|cannot stat|not found/i.test(message);
}

function createErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function runLocalCommandWithStdin(
  command: HostCommand,
  stdin: Buffer | Readable,
  options: CommandOptions = {}
): Promise<CommandResult> {
  throwIfCancelled(options.signal);
  const timeout = options.timeoutMs ?? 120_000;
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      if (error) {
        child.kill('SIGKILL');
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        reject(error);
      } else {
        resolve({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8')
        });
      }
    };

    const cancel = () =>
      finish(new SandboxLifecycleError('cancelled', 'Sandbox startup cancelled'));
    const timer = setTimeout(
      () =>
        finish(
          new SandboxLifecycleError(
            'timeout',
            `${command.executable} command timed out`
          )
        ),
      timeout
    );
    const collect = (chunks: Buffer[], data: Buffer) => {
      size += data.length;
      if (size > limit) {
        finish(
          new SandboxLifecycleError(
            'command',
            'Host command exceeded its output limit'
          )
        );
      } else {
        chunks.push(data);
      }
    };

    child.stdout.on('data', (data: Buffer) => collect(stdout, data));
    child.stderr.on('data', (data: Buffer) => collect(stderr, data));
    child.stdin.on('error', () => {
      // Ignore EPIPE when the remote process exits early; `close` reports the error.
    });
    child.once('error', (error) =>
      finish(
        new SandboxLifecycleError(
          'prerequisite',
          `Cannot execute ${command.executable}: ${error.message}`,
          { cause: error }
        )
      )
    );
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish();
      } else {
        finish(
          new SandboxLifecycleError(
            'command',
            `${command.executable} failed (${signal ?? code}): ${Buffer.concat(stderr).toString('utf8').trim()}`
          )
        );
      }
    });

    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) {
      cancel();
      return;
    }

    if (Buffer.isBuffer(stdin)) {
      child.stdin.end(stdin);
    } else {
      stdin.on('error', (error) =>
        finish(
          new SandboxLifecycleError(
            'command',
            `Failed to stream input to ${command.executable}: ${error.message}`,
            { cause: error }
          )
        )
      );
      stdin.pipe(child.stdin);
    }
  });
}
