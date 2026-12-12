import { constants, existsSync, type Stats } from 'fs';
import { lstat, open, readdir, readFile, realpath, stat, type FileHandle } from 'fs/promises';
import { homedir } from 'os';
import { dirname, extname, isAbsolute, join, posix as posixPath, relative, resolve, sep } from 'path';
import { Readable } from 'node:stream';
import { parseJsonlRecords } from '@tauren/shared/sessions/jsonl';
import { readSessionJsonlHeader } from '../pi/sessionJsonl';
import { readSessionSummary } from '@tauren/shared/sessions/sessionSummaryParser';
import type { SandboxHostTransport } from '../sbx/hostTransport';
import type { ListPiSessionsOptions, PiSessionCandidate, RawSessionInfo, SessionListItem } from './types';
import { decorateSessionTree } from '@tauren/shared/sessions/sessionTree';
import { mapWithConcurrency } from '../shared/mapWithConcurrency';
import { isRecord } from '../shared/typeGuards';
export type { ListPiSessionsOptions, PiSessionCandidate, SessionListItem } from './types';

const piSessionDirEnvName = 'PI_CODING_AGENT_SESSION_DIR';
const maxConcurrentSessionFileReads = 8;
const maxSbxHeaderBytes = 64 * 1024;

export type SbxSessionScope = {
  /** Canonical absolute paths returned by the provider's SBX path resolver. */
  sbxSessionStore?: string;
  sbxWorkspace?: string;
  /** Optional host transport for reading session files on a Remote - SSH host. */
  hostTransport?: SandboxHostTransport;
};

type SbxSessionListOptions = SbxSessionScope & Pick<
  ListPiSessionsOptions, 'currentSessionFile' | 'onProgress' | 'onMetrics'
>;

type SbxSessionFile = SessionFileStats & {
  handle?: FileHandle;
  content?: string;
  workspace: string;
};

type SessionFileStats = {
  path: string;
  stats: Stats;
};

export async function listPiSessionCandidates(options: ListPiSessionsOptions = {}): Promise<PiSessionCandidate[]> {
  const env = options.env ?? process.env;
  const sessionDir = options.sessionDir
    ?? await resolveConfiguredSessionDir(options.cwd, options.currentSessionFile, env);

  return sessionDir ? listSessionCandidatesFromDir(sessionDir) : [];
}

export async function listSbxSessions(options: SbxSessionListOptions): Promise<SessionListItem[]> {
  const { sessionFiles, openFile } = await resolveSbxSessionFiles(options);
  const entries = await mapWithConcurrency(sessionFiles, maxConcurrentSessionFileReads, async (path) => {
    const file = await openFile(path);
    if (!file) return undefined;

    try {
      const summary = await readSessionSummary(file.path, file.stats, streamSbxSession(file));
      if (!summary || !await matchesWorkspace(summary.cwd, file.workspace, options.hostTransport)) return undefined;
      return { session: markSessionMetadataReady({ ...summary, cwd: file.workspace }), bytes: file.stats.size };
    } catch {
      return undefined;
    } finally {
      await file.handle?.close();
    }
  });
  const ready = entries.filter((entry) => entry !== undefined);
  const sessions = decorateSessions(ready.map(({ session }) => session), options.currentSessionFile);
  if (sessions.length) options.onProgress?.(sessions);
  options.onMetrics?.({
    sessionCount: sessions.length,
    totalBytes: ready.reduce((total, { bytes }) => total + bytes, 0),
    cacheHits: 0,
    cacheMisses: sessions.length
  });
  return sessions;
}

export async function discoverSbxSessionFiles(options: SbxSessionScope, explicitFiles?: string[]) {
  const { sessionFiles, openFile } = await resolveSbxSessionFiles(options, explicitFiles);
  return {
    sessionFiles,
    async *readRecords(path: string): AsyncGenerator<unknown> {
      const file = await openFile(path);
      if (!file) return;

      try {
        let first = true;
        for await (const record of parseJsonlRecords(streamSbxSession(file))) {
          if (first) {
            first = false;
            if (!isRecord(record) || record.type !== 'session' || typeof record.id !== 'string'
              || !await matchesWorkspace(record.cwd, file.workspace, options.hostTransport)) return;
            yield { ...record, cwd: file.workspace };
          } else {
            // A second header must not change the workspace during a scan.
            if (isRecord(record) && record.type === 'session') continue;
            yield record;
          }
        }
      } finally {
        await file.handle?.close();
      }
    }
  };
}

async function resolveSbxSessionFiles(options: SbxSessionScope, explicitFiles?: string[]) {
  const { sbxSessionStore: store, sbxWorkspace: workspace, hostTransport } = options;
  if (hostTransport?.kind === 'ssh') {
    if (store && workspace && posixPath.isAbsolute(store) && posixPath.isAbsolute(workspace)) {
      const fromWorkspace = posixPath.relative(workspace, store);
      if (fromWorkspace === '..' || fromWorkspace.startsWith('../') || posixPath.isAbsolute(fromWorkspace)) {
        try {
          if (
            await isCanonicalDirectory(store, hostTransport) &&
            await isCanonicalDirectory(workspace, hostTransport)
          ) {
            const files = explicitFiles
              ?? (await hostTransport.readdir(store)).map((name) => posixPath.join(store, name));
            return {
              sessionFiles: files.filter(
                (filePath) =>
                  posixPath.resolve(filePath) === filePath &&
                  posixPath.dirname(filePath) === store &&
                  posixPath.extname(filePath) === '.jsonl'
              ),
              openFile: (filePath: string) =>
                openRemoteSbxSessionFile(filePath, store, workspace, hostTransport)
            };
          }
        } catch {
          // A missing or inaccessible remote SBX store never triggers local Pi discovery.
        }
      }
    }
    return { sessionFiles: [], openFile: async (_path: string) => undefined };
  }

  if (store && workspace && isAbsolute(store) && isAbsolute(workspace)) {
    const fromWorkspace = relative(workspace, store);
    if (fromWorkspace === '..' || fromWorkspace.startsWith(`..${sep}`) || isAbsolute(fromWorkspace)) {
      try {
        if (await isCanonicalDirectory(store) && await isCanonicalDirectory(workspace)) {
          const files = explicitFiles ?? (await readdir(store)).map((name) => join(store, name));
          return {
            sessionFiles: files.filter((path) => resolve(path) === path && dirname(path) === store && extname(path) === '.jsonl'),
            openFile: (path: string) => openSbxSessionFile(path, store, workspace)
          };
        }
      } catch {
        // A missing or inaccessible SBX store never triggers local Pi discovery.
      }
    }
  }
  return { sessionFiles: [], openFile: async (_path: string) => undefined };
}

async function isCanonicalDirectory(
  targetPath: string,
  hostTransport?: SandboxHostTransport
): Promise<boolean> {
  if (hostTransport?.kind === 'ssh') {
    const resolved = await hostTransport.realpath(targetPath);
    if (resolved !== targetPath) return false;
    const entry = await hostTransport.lstat(targetPath);
    return Boolean(entry?.isDirectory && !entry.isSymbolicLink);
  }
  return await realpath(targetPath) === targetPath && (await lstat(targetPath)).isDirectory();
}

async function openRemoteSbxSessionFile(
  filePath: string,
  store: string,
  workspace: string,
  hostTransport: SandboxHostTransport
): Promise<SbxSessionFile | undefined> {
  try {
    if (!await isCanonicalDirectory(store, hostTransport)) return undefined;
    const entry = await hostTransport.lstat(filePath);
    if (!entry || !entry.isFile || entry.isSymbolicLink) return undefined;
    if (await hostTransport.realpath(filePath) !== filePath) return undefined;

    const content = await hostTransport.readFile(filePath);
    const newline = content.indexOf('\n');
    const firstLine = newline === -1 ? content : content.slice(0, newline);
    if (Buffer.byteLength(firstLine, 'utf8') >= maxSbxHeaderBytes) return undefined;
    const header: unknown = JSON.parse(firstLine);
    if (!isRecord(header) || header.type !== 'session' || typeof header.id !== 'string'
      || !await matchesWorkspace(header.cwd, workspace, hostTransport)) return undefined;

    const stats = {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      mtime: new Date(entry.mtimeMs)
    } as Stats;
    return { path: filePath, stats, content, workspace };
  } catch {
    return undefined;
  }
}

async function openSbxSessionFile(path: string, store: string, workspace: string): Promise<SbxSessionFile | undefined> {
  let handle: FileHandle | undefined;
  try {
    // O_NOFOLLOW rejects a final-component symlink even if the entry changes
    // after enumeration. O_NONBLOCK keeps replaced FIFOs from blocking discovery.
    if (!await isCanonicalDirectory(store)) return undefined;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || await realpath(path) !== path) return undefined;
    const current = await lstat(path);
    if (!current.isFile() || stats.dev !== current.dev || stats.ino !== current.ino) return undefined;

    const buffer = Buffer.alloc(Math.min(stats.size, maxSbxHeaderBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline === -1 && bytesRead >= maxSbxHeaderBytes) return undefined;
    const header: unknown = JSON.parse(buffer.toString('utf8', 0, newline === -1 ? bytesRead : newline));
    if (!isRecord(header) || header.type !== 'session' || typeof header.id !== 'string'
      || !await matchesWorkspace(header.cwd, workspace)) return undefined;

    const file = { path, stats, handle, workspace };
    handle = undefined;
    return file;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function matchesWorkspace(
  value: unknown,
  workspace: string,
  hostTransport?: SandboxHostTransport
): Promise<boolean> {
  if (hostTransport?.kind === 'ssh') {
    return typeof value === 'string' && posixPath.isAbsolute(value)
      && await hostTransport.realpath(value) === workspace
      && await isCanonicalDirectory(workspace, hostTransport);
  }
  return typeof value === 'string' && isAbsolute(value)
    && await realpath(value) === workspace && await isCanonicalDirectory(workspace);
}

function streamSbxSession({ handle, content }: SbxSessionFile) {
  if (handle) {
    return handle.createReadStream({ encoding: 'utf8', start: 0, autoClose: false });
  }
  return Readable.from([content ?? '']);
}

async function listSessionCandidatesFromDir(sessionDir: string): Promise<PiSessionCandidate[]> {
  if (!existsSync(sessionDir)) {
    return [];
  }

  let names: string[];

  try {
    names = await readdir(sessionDir);
  } catch {
    return [];
  }

  const sessions = await mapWithConcurrency(
    names
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => join(sessionDir, name)),
    maxConcurrentSessionFileReads,
    buildSessionCandidate
  );

  return sessions.filter((session): session is PiSessionCandidate => Boolean(session));
}

function decorateSessions(
  sessions: RawSessionInfo[],
  currentSessionFile: string | undefined
): SessionListItem[] {
  return decorateSessionTree(sessions, currentSessionFile);
}

async function resolveConfiguredSessionDir(
  cwd: string | undefined,
  currentSessionFile: string | undefined,
  env: NodeJS.ProcessEnv
): Promise<string | undefined> {
  const envSessionDir = env[piSessionDirEnvName];

  if (envSessionDir) {
    return resolveSessionDirPath(envSessionDir, cwd);
  }

  const settingsSessionDir = await readConfiguredSessionDir(cwd);

  if (settingsSessionDir) {
    return resolveSessionDirPath(settingsSessionDir, cwd);
  }

  if (cwd) {
    return getDefaultSessionDir(cwd);
  }

  return currentSessionFile ? dirname(currentSessionFile) : undefined;
}

async function readConfiguredSessionDir(cwd: string | undefined): Promise<string | undefined> {
  const [globalSettings, projectSettings] = await Promise.all([
    readSettings(join(homedir(), '.pi', 'agent', 'settings.json')),
    cwd ? readSettings(join(cwd, '.pi', 'settings.json')) : Promise.resolve(undefined)
  ]);

  const value = projectSettings?.sessionDir ?? globalSettings?.sessionDir;
  return typeof value === 'string' && value ? value : undefined;
}

async function readSettings(path: string): Promise<{ sessionDir?: unknown } | undefined> {
  try {
    const content = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function getDefaultSessionDir(cwd: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return join(getDefaultSessionsRoot(), safePath);
}

function getDefaultSessionsRoot(): string {
  return join(homedir(), '.pi', 'agent', 'sessions');
}

function resolveSessionDirPath(path: string, cwd: string | undefined): string {
  const expanded = expandTildePath(path);
  return isAbsolute(expanded) || !cwd ? expanded : resolve(cwd, expanded);
}

function expandTildePath(path: string): string {
  if (path === '~') {
    return homedir();
  }

  if (path.startsWith('~/')) {
    return join(homedir(), path.slice(2));
  }

  return path;
}

async function buildSessionCandidate(filePath: string): Promise<PiSessionCandidate | undefined> {
  try {
    const stats = await stat(filePath);
    const header = await readSessionJsonlHeader(filePath);

    if (!header || typeof header.id !== 'string') {
      return undefined;
    }

    return {
      path: filePath,
      id: header.id,
      cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
      mtimeMs: stats.mtimeMs,
      size: stats.size
    };
  } catch {
    return undefined;
  }
}

function markSessionMetadataReady(session: RawSessionInfo): RawSessionInfo {
  return { ...session, metadataState: 'ready' };
}
