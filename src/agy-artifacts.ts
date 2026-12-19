/**
 * Fork-only read-only discovery and file serving for Antigravity (`agy`) session
 * artifacts under `${appDataDir}/brain/<acpSessionId>/` and `scratch/`.
 *
 * Strictly passive filesystem observation: never reads `.pb` state or internal ports.
 */

import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, join, posix, relative, resolve, sep } from 'node:path';

export type AgyArtifactProviderId = 'agy-brain' | 'agy-scratch';

export interface ArtifactProviderInfo {
  readonly id: AgyArtifactProviderId;
  readonly name: string;
  readonly capabilities: readonly ['static'];
  readonly default: boolean;
}

export interface ArtifactInfo {
  readonly id: `art_${string}`;
  readonly provider: AgyArtifactProviderId;
  readonly sessionID?: string;
  readonly title: string;
  readonly entry: string;
  readonly url: string;
  readonly time: {
    readonly created: number;
    readonly updated: number;
  };
}

export interface ArtifactContent {
  readonly info: ArtifactInfo;
  readonly files: Record<string, string>;
}

export type ArtifactViewResult =
  | { readonly status: 'ok'; readonly bytes: Uint8Array; readonly mime: string }
  | { readonly status: 'forbidden' }
  | { readonly status: 'not_found' };

export interface AgySessionBinding {
  readonly sessionID: string;
  readonly acpSessionId: string;
}

export const AGY_ARTIFACT_PROVIDERS: readonly ArtifactProviderInfo[] = [
  {
    id: 'agy-brain',
    name: 'Antigravity Brain',
    capabilities: ['static'],
    default: true,
  },
  {
    id: 'agy-scratch',
    name: 'Antigravity Scratch',
    capabilities: ['static'],
    default: false,
  },
] as const;

const METADATA_SUFFIX = '.metadata.json';
const SYSTEM_GENERATED_DIR = '.system_generated';

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

function mimeForPath(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function normalizeViewSubpath(rawSubpath: string): string | undefined {
  if (rawSubpath.startsWith('/') || rawSubpath.startsWith('\\') || rawSubpath.includes('\0')) {
    return undefined;
  }
  const rawSegments = rawSubpath.split('/');
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return undefined;
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return undefined;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments.join('/');
}

function encodePathSegments(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function deterministicArtifactId(acpSessionId: string, relPath: string): `art_${string}` {
  const digest = createHash('sha256').update(`${acpSessionId}\0${relPath}`).digest('hex').slice(0, 24);
  return `art_${digest}`;
}

function isSafeSessionDirName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  return !name.includes('/') && !name.includes('\\') && !name.includes('\0') && basename(name) === name;
}

function providerForRelPath(relPath: string): AgyArtifactProviderId {
  return relPath === 'scratch' || relPath.startsWith('scratch/') ? 'agy-scratch' : 'agy-brain';
}

async function readMetadataTitle(metaPath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const title = (parsed as { title?: unknown }).title;
      if (typeof title === 'string' && title.trim().length > 0) {
        return title.trim();
      }
    }
  } catch {
    // Missing or malformed sidecar metadata simply falls back to relative path.
  }
  return undefined;
}

interface DiscoveredFile {
  readonly info: ArtifactInfo;
  readonly absPath: string;
  readonly acpSessionId: string;
}

async function walkSessionArtifacts(
  sessionRoot: string,
  sessionID: string,
  acpSessionId: string,
  currentRelDir: string,
  out: DiscoveredFile[],
): Promise<void> {
  const currentAbsDir = currentRelDir ? join(sessionRoot, currentRelDir) : sessionRoot;
  let entries;
  try {
    entries = await readdir(currentAbsDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.name === SYSTEM_GENERATED_DIR) continue;
    const relPath = currentRelDir ? posix.join(currentRelDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      await walkSessionArtifacts(sessionRoot, sessionID, acpSessionId, relPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(METADATA_SUFFIX)) continue;

    const absPath = join(sessionRoot, relPath);
    let fileStat;
    try {
      fileStat = await stat(absPath);
    } catch {
      continue;
    }
    const updated = fileStat.mtimeMs;
    const created = fileStat.birthtimeMs > 0 ? fileStat.birthtimeMs : Math.min(fileStat.ctimeMs, updated);
    const id = deterministicArtifactId(acpSessionId, relPath);
    const enrichedTitle = await readMetadataTitle(`${absPath}${METADATA_SUFFIX}`);
    out.push({
      absPath,
      acpSessionId,
      info: {
        id,
        provider: providerForRelPath(relPath),
        sessionID,
        title: enrichedTitle ?? relPath,
        entry: relPath,
        url: `/api/experimental/artifacts/${encodeURIComponent(id)}/view/${encodePathSegments(relPath)}`,
        time: { created, updated },
      },
    });
  }
}

async function discoverAll(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = [];
  const seenAcp = new Set<string>();
  for (const binding of bindings) {
    if (!isSafeSessionDirName(binding.acpSessionId) || seenAcp.has(binding.acpSessionId)) continue;
    seenAcp.add(binding.acpSessionId);
    const sessionRoot = join(appDataDir, 'brain', binding.acpSessionId);
    await walkSessionArtifacts(sessionRoot, binding.sessionID, binding.acpSessionId, '', out);
  }
  out.sort((a, b) => b.info.time.updated - a.info.time.updated || a.info.id.localeCompare(b.info.id));
  return out;
}

/**
 * List Antigravity artifacts across bound sessions, optionally filtered by `sessionID` or `provider`,
 * sorted newest `time.updated` first.
 */
export async function listAgyArtifacts(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
  filter?: { readonly sessionID?: string; readonly provider?: string },
): Promise<ArtifactInfo[]> {
  const filteredBindings = filter?.sessionID
    ? bindings.filter((b) => b.sessionID === filter.sessionID)
    : bindings;
  const discovered = await discoverAll(appDataDir, filteredBindings);
  return discovered
    .map((item) => item.info)
    .filter((info) => !filter?.provider || info.provider === filter.provider);
}

export interface AgyArtifactStore {
  list(filter?: { readonly sessionID?: string; readonly provider?: string }): Promise<ArtifactInfo[]>;
  has(artifactID: string): Promise<boolean>;
  get(artifactID: string): Promise<ArtifactContent | undefined>;
  view(artifactID: string, rawSubpath?: string): Promise<ArtifactViewResult>;
}

/** Bundle `(appDataDir, bindings)` into a single read-only Antigravity artifact store. */
export function createAgyArtifactStore(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
): AgyArtifactStore {
  return {
    list: (filter) => listAgyArtifacts(appDataDir, bindings, filter),
    has: async (artifactID) => (await findDiscoveredArtifact(appDataDir, bindings, artifactID)) !== undefined,
    get: (artifactID) => getAgyArtifactContent(appDataDir, bindings, artifactID),
    view: (artifactID, rawSubpath) => readAgyArtifactView(appDataDir, bindings, artifactID, rawSubpath),
  };
}

function isPathInside(rootDir: string, targetPath: string): boolean {
  return targetPath.startsWith(`${rootDir}${sep}`);
}

async function findDiscoveredArtifact(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
  artifactID: string,
): Promise<DiscoveredFile | undefined> {
  const discovered = await discoverAll(appDataDir, bindings);
  return discovered.find((item) => item.info.id === artifactID);
}

/**
 * Read an artifact's metadata and UTF-8 text file contents (`files` is empty for binary files).
 */
export async function getAgyArtifactContent(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
  artifactID: string,
): Promise<ArtifactContent | undefined> {
  const match = await findDiscoveredArtifact(appDataDir, bindings, artifactID);
  if (!match) return undefined;
  let bytes: Buffer;
  try {
    bytes = await readFile(match.absPath);
  } catch {
    return undefined;
  }
  const files: Record<string, string> =
    isUtf8(bytes) && !bytes.includes(0) ? { [match.info.entry]: bytes.toString('utf8') } : {};
  return { info: match.info, files };
}

/**
 * Serve raw artifact bytes for `/api/experimental/artifacts/:artifactID/view/*` with path-traversal protection.
 */
export async function readAgyArtifactView(
  appDataDir: string,
  bindings: readonly AgySessionBinding[],
  artifactID: string,
  rawSubpath?: string,
): Promise<ArtifactViewResult> {
  let normalizedSubpath: string | undefined;
  if (rawSubpath !== undefined && rawSubpath !== '') {
    normalizedSubpath = normalizeViewSubpath(rawSubpath);
    if (normalizedSubpath === undefined) return { status: 'forbidden' };
  }

  const match = await findDiscoveredArtifact(appDataDir, bindings, artifactID);
  if (!match) return { status: 'not_found' };

  const targetRel = normalizedSubpath ?? match.info.entry;
  if (targetRel !== match.info.entry) return { status: 'not_found' };

  const sessionRoot = resolve(appDataDir, 'brain', match.acpSessionId);
  const resolvedTarget = resolve(sessionRoot, targetRel);
  if (!isPathInside(sessionRoot, resolvedTarget)) {
    return { status: 'forbidden' };
  }

  try {
    const [realRoot, realTarget] = await Promise.all([realpath(sessionRoot), realpath(resolvedTarget)]);
    if (!isPathInside(realRoot, realTarget)) {
      return { status: 'forbidden' };
    }
    const bytes = await readFile(realTarget);
    return { status: 'ok', bytes, mime: mimeForPath(realTarget) };
  } catch {
    return { status: 'not_found' };
  }
}

const AGY_BINARY_NAMES = new Set(['agy', 'antigravity', 'antigravity-cli']);

/** Return true when `command` or `typedCommand` refers to an Antigravity (`agy`) CLI executable. */
export function isAgyAgentCommand(command: string, typedCommand?: string): boolean {
  for (const candidate of [command, typedCommand]) {
    if (!candidate) continue;
    const base = candidate.split(/[/\\]/).pop() ?? '';
    const stem = base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (AGY_BINARY_NAMES.has(stem)) return true;
  }
  return false;
}

/** Return true when `agentInfo.name` identifies an Antigravity (`agy`) agent. */
export function isAgyAgentName(agentName?: string): boolean {
  if (!agentName) return false;
  return AGY_BINARY_NAMES.has(agentName.trim().toLowerCase());
}

function tryRealpathSync(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * If `rawTargetPath` resolves to a non-metadata artifact file inside `${appDataDir}/brain/${acpSessionId}/`
 * (outside `.system_generated/`), return its POSIX relative path; otherwise return `undefined`.
 */
export function resolveBrainArtifactRelPath(
  appDataDir: string,
  acpSessionId: string,
  rawTargetPath: string,
  baseDirectory?: string,
): string | undefined {
  if (!isSafeSessionDirName(acpSessionId) || !rawTargetPath.trim()) return undefined;
  const sessionRoot = tryRealpathSync(join(appDataDir, 'brain', acpSessionId));
  const resolvedTarget = tryRealpathSync(
    baseDirectory ? resolve(baseDirectory, rawTargetPath) : resolve(rawTargetPath),
  );
  if (!isPathInside(sessionRoot, resolvedTarget)) return undefined;
  const rel = relative(sessionRoot, resolvedTarget).split(sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('..')) return undefined;
  const segments = rel.split('/');
  if (segments.includes(SYSTEM_GENERATED_DIR)) return undefined;
  if (rel.endsWith(METADATA_SUFFIX)) return undefined;
  return rel;
}

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'patch',
  'apply_patch',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

/** Return true if the completed tool represents a file write/edit operation. */
export function isArtifactWriteTool(toolName: string, reportedName?: string): boolean {
  return (
    WRITE_TOOL_NAMES.has(toolName.toLowerCase()) ||
    (reportedName !== undefined && WRITE_TOOL_NAMES.has(reportedName.toLowerCase()))
  );
}

const CANDIDATE_PATH_KEYS = new Set(['path', 'file_path', 'filepath', 'targetfile', 'target_file', 'file']);

/** Extract candidate target file paths from normalized tool `input`, ACP `locations`, and `metadata.files`. */
export function extractArtifactCandidatePaths(
  input: unknown,
  locations?: unknown,
  metadata?: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (CANDIDATE_PATH_KEYS.has(key.toLowerCase())) add(value);
    }
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc === 'object' && !Array.isArray(loc)) {
        add((loc as { path?: unknown }).path);
      }
    }
  }
  const files = metadata?.['files'];
  if (Array.isArray(files)) {
    for (const file of files) {
      if (file && typeof file === 'object' && !Array.isArray(file)) {
        const entry = file as { filePath?: unknown; relativePath?: unknown };
        add(entry.filePath ?? entry.relativePath);
      }
    }
  }
  return out;
}
