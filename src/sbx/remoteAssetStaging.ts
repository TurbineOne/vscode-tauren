/**
 * Versioned staging of Tauren's bundled runtime assets (such as
 * `resources/generated-sbx-kit` and later `devcontainerMcp.js`) onto a
 * Remote - SSH sandbox host under `~/.tauren/runtime/<version>/`.
 *
 * When targeting a local sandbox host, staging is a no-op and returns the
 * extension's local asset path directly. When targeting a Remote - SSH host,
 * assets are archived locally with `tar` and piped over OpenSSH into a
 * temporary directory before being swapped into place atomically.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { quoteRemoteArgument } from '@tauren/shared/ssh/serverLaunch';
import type { SandboxHostTransport } from './hostTransport';
import {
  SandboxLifecycleError,
  throwIfCancelled,
  type CommandOptions
} from './process';

export interface StageServerMixinOptions {
  /** Local absolute path to `resources/generated-sbx-kit`. */
  localKitDirectory: string;
  /** Extension or kit version used to namespace `~/.tauren/runtime/<version>`. */
  version: string;
  /** Target sandbox host transport (`local` or `ssh`). */
  hostTransport: SandboxHostTransport;
  /** Optional command timeout and cancellation signal. */
  commandOptions?: CommandOptions;
  /** Optional archive builder seam for unit tests. */
  createTarGzBuffer?: (sourceDirectory: string) => Promise<Buffer>;
}

export interface StagedServerMixinResult {
  /** Path to `generated-sbx-kit` usable by `sbx create --kit` on the host. */
  serverMixinDirectory: string;
  /** True when files were uploaded during this call; false when reused/local. */
  staged: boolean;
}

/**
 * Ensures `resources/generated-sbx-kit` is present on the sandbox host under
 * `~/.tauren/runtime/<version>/generated-sbx-kit` when using a Remote - SSH
 * host, returning the host-visible directory path.
 */
export async function stageServerMixinKit(
  options: StageServerMixinOptions
): Promise<StagedServerMixinResult> {
  const { localKitDirectory, version, hostTransport, commandOptions } = options;

  if (hostTransport.kind === 'local') {
    return {
      serverMixinDirectory: localKitDirectory,
      staged: false
    };
  }

  validateVersionSegment(version);
  throwIfCancelled(commandOptions?.signal);

  const remoteHome = await hostTransport.getHomeDirectory(commandOptions);
  const runtimeDir = path.posix.join(remoteHome, '.tauren', 'runtime');
  const versionDir = path.posix.join(runtimeDir, version);
  const targetKitDir = path.posix.join(versionDir, 'generated-sbx-kit');

  const localManifestPath = path.join(localKitDirectory, 'build-manifest.json');
  const localManifest = await readOptionalLocalFile(localManifestPath);

  if (localManifest !== undefined) {
    const remoteManifestPath = path.posix.join(
      targetKitDir,
      'build-manifest.json'
    );
    const remoteManifest = await readOptionalRemoteFile(
      hostTransport,
      remoteManifestPath,
      commandOptions
    );
    if (remoteManifest === localManifest) {
      return {
        serverMixinDirectory: targetKitDir,
        staged: false
      };
    }
  }

  const buildArchive = options.createTarGzBuffer ?? createLocalTarGzBuffer;
  const tarBuffer = await buildArchive(localKitDirectory);
  throwIfCancelled(commandOptions?.signal);

  const quotedVersionDir = quoteRemoteArgument(versionDir);
  const quotedTargetDir = quoteRemoteArgument(targetKitDir);

  // Extract into a sibling temp directory inside `~/.tauren/runtime/<version>`
  // and atomically swap into place so concurrent or interrupted runs never
  // leave a half-extracted kit directory.
  const extractScript = [
    'set -eu',
    `mkdir -p -m 700 ${quotedVersionDir}`,
    `tmp=$(mktemp -d ${quoteRemoteArgument(`${versionDir}/.stage-kit-XXXXXX`)})`,
    'trap \'rm -rf "$tmp"\' EXIT',
    'tar -xzf - -C "$tmp"',
    `rm -rf ${quotedTargetDir}`,
    `mv "$tmp" ${quotedTargetDir}`
  ].join('; ');

  await hostTransport.runCommandWithStdin(
    { executable: 'sh', args: ['-c', extractScript] },
    tarBuffer,
    commandOptions
  );

  return {
    serverMixinDirectory: targetKitDir,
    staged: true
  };
}

function validateVersionSegment(version: string): void {
  const trimmed = version.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    !/^[A-Za-z0-9._+-]+$/.test(trimmed)
  ) {
    throw new SandboxLifecycleError(
      'incompatible',
      `Invalid Tauren runtime staging version: "${version}"`
    );
  }
}

export interface StageDevcontainerMcpOptions {
  /** Local absolute path to `out/devcontainerMcp.js`. */
  localScriptPath: string;
  /** Extension version used to namespace `~/.tauren/runtime/<version>`. */
  version: string;
  /** Target sandbox host transport (`local` or `ssh`). */
  hostTransport: SandboxHostTransport;
  /** Optional command timeout and cancellation signal. */
  commandOptions?: CommandOptions;
}

export interface StagedDevcontainerMcpResult {
  /** Path to `devcontainerMcp.js` usable by `sbx mcp add` on the host. */
  scriptPath: string;
  /** True when the script was uploaded during this call; false when reused/local. */
  staged: boolean;
}

/**
 * Ensures `out/devcontainerMcp.js` is present on the sandbox host under
 * `~/.tauren/runtime/<version>/devcontainerMcp.js` when using a Remote - SSH
 * host. Compares a companion `.sha256` marker so repeated runs skip uploading
 * when the bundle has not changed, and swaps the uploaded file atomically.
 */
export async function stageDevcontainerMcpScript(
  options: StageDevcontainerMcpOptions
): Promise<StagedDevcontainerMcpResult> {
  const { localScriptPath, version, hostTransport, commandOptions } = options;

  if (hostTransport.kind === 'local') {
    return {
      scriptPath: localScriptPath,
      staged: false
    };
  }

  validateVersionSegment(version);
  throwIfCancelled(commandOptions?.signal);

  const scriptBuffer = await fs.readFile(localScriptPath);
  const localHash = createHash('sha256').update(scriptBuffer).digest('hex');

  const remoteHome = await hostTransport.getHomeDirectory(commandOptions);
  const versionDir = path.posix.join(remoteHome, '.tauren', 'runtime', version);
  const targetScriptPath = path.posix.join(versionDir, 'devcontainerMcp.js');
  const hashMarkerPath = path.posix.join(versionDir, 'devcontainerMcp.sha256');

  const remoteHash = (
    await readOptionalRemoteFile(hostTransport, hashMarkerPath, commandOptions)
  )?.trim();
  if (remoteHash === localHash) {
    return {
      scriptPath: targetScriptPath,
      staged: false
    };
  }

  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const tmpScriptPath = `${targetScriptPath}.tmp.${nonce}`;
  const tmpHashPath = `${hashMarkerPath}.tmp.${nonce}`;

  const remoteScript = [
    'set -eu',
    `mkdir -p ${quoteRemoteArgument(versionDir)}`,
    `cat > ${quoteRemoteArgument(tmpScriptPath)}`,
    `chmod 755 ${quoteRemoteArgument(tmpScriptPath)}`,
    `mv -f ${quoteRemoteArgument(tmpScriptPath)} ${quoteRemoteArgument(targetScriptPath)}`,
    `printf '%s\\n' ${quoteRemoteArgument(localHash)} > ${quoteRemoteArgument(tmpHashPath)}`,
    `mv -f ${quoteRemoteArgument(tmpHashPath)} ${quoteRemoteArgument(hashMarkerPath)}`
  ].join(' && ');

  await hostTransport.runCommandWithStdin(
    { executable: 'sh', args: ['-c', remoteScript] },
    scriptBuffer,
    commandOptions
  );

  return {
    scriptPath: targetScriptPath,
    staged: true
  };
}

async function readOptionalLocalFile(
  filePath: string
): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function readOptionalRemoteFile(
  hostTransport: SandboxHostTransport,
  filePath: string,
  commandOptions?: CommandOptions
): Promise<string | undefined> {
  try {
    return await hostTransport.readFile(filePath, commandOptions);
  } catch {
    return undefined;
  }
}

/**
 * Creates a gzipped tar archive of `sourceDirectory` in memory using the host's
 * `tar` executable without a shell.
 */
export function createLocalTarGzBuffer(
  sourceDirectory: string
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-czf', '-', '-C', sourceDirectory, '.'], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) =>
      reject(
        new SandboxLifecycleError(
          'prerequisite',
          `Cannot execute tar to stage remote sandbox kit: ${error.message}`,
          { cause: error }
        )
      )
    );
    child.once('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
      } else {
        reject(
          new SandboxLifecycleError(
            'command',
            `tar failed while staging remote sandbox kit (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`
          )
        );
      }
    });
  });
}
