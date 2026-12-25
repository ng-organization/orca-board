import { accessSync, constants, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import {
  readNonEmptyEnv,
  resolveAccountConfigDir,
  resolveEffectiveHomeDir,
  resolveXdgCacheHome,
  resolveXdgDataHome,
} from "@orca-board/host-runtime";
import type { OwnerQuoteConversationFormat } from "../leak-guard/owner-quote-conversation.ts";
import {
  canonicalizeWithExistingAncestor,
  hashCanonicalPathSha256,
  isMissingTranscriptPathError,
  toTranscriptUnreadableError,
} from "../shared/sqlite-cache-error.ts";
import {
  toTranscriptStatSnapshot,
  type TranscriptStatSnapshot,
} from "./transcript-stream.ts";

export interface DiscoveredConversationFile {
  readonly format: OwnerQuoteConversationFormat;
  readonly path: string;
  readonly sessionId: string;
}

interface DiscoveredConversationFileWithRoot extends DiscoveredConversationFile {
  readonly canonicalRoot: string;
}

export interface DiscoveredFileWithStat {
  readonly file: DiscoveredConversationFile;
  readonly st: TranscriptStatSnapshot;
  readonly pathHash: Buffer;
  readonly pathHashHex: string;
  readonly rootHash: Buffer;
  readonly rootHashHex: string;
  readonly formatCode: number;
}

const FORMAT_CLAUDE = 1;
const FORMAT_AGY = 2;
const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
const AGY_SWAP_HOME_ENV = "AGY_SWAP_HOME";
const AGY_SWAP_GEMINI_DIR_ENV = "AGY_SWAP_GEMINI_DIR";
const EXCLUDE_LIST_FILENAME = "owner-quote-exclude.txt";

function encodeConversationFormat(format: OwnerQuoteConversationFormat): number {
  return format === "claude_code" ? FORMAT_CLAUDE : FORMAT_AGY;
}

function statReadableTranscriptQuietly(filePath: string): TranscriptStatSnapshot | null {
  try {
    const snap = toTranscriptStatSnapshot(statSync(filePath, { bigint: true }));
    if (snap === null) {
      return null;
    }
    accessSync(filePath, constants.R_OK);
    return snap;
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) {
      return null;
    }
    throw toTranscriptUnreadableError(err);
  }
}

export function collectDiscoveredTranscriptStats(
  roots: readonly string[],
): readonly DiscoveredFileWithStat[] {
  const out: DiscoveredFileWithStat[] = [];
  const rootHashCache = new Map<string, { readonly buf: Buffer; readonly hex: string }>();
  for (const entry of discoverConversationFilesWithRoots(roots)) {
    const st = statReadableTranscriptQuietly(entry.path);
    if (st === null) {
      continue;
    }
    let rootEntry = rootHashCache.get(entry.canonicalRoot);
    if (rootEntry === undefined) {
      const buf = hashCanonicalPathSha256(entry.canonicalRoot);
      rootEntry = { buf, hex: buf.toString("hex") };
      rootHashCache.set(entry.canonicalRoot, rootEntry);
    }
    const pathHash = hashCanonicalPathSha256(entry.path);
    out.push({
      file: { format: entry.format, path: entry.path, sessionId: entry.sessionId },
      st,
      pathHash,
      pathHashHex: pathHash.toString("hex"),
      rootHash: rootEntry.buf,
      rootHashHex: rootEntry.hex,
      formatCode: encodeConversationFormat(entry.format),
    });
  }
  return out;
}

function readDirEntriesQuietly(dirPath: string): readonly Dirent[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) {
      return [];
    }
    throw toTranscriptUnreadableError(err);
  }
}

function isRegularFileQuietly(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) {
      return false;
    }
    throw toTranscriptUnreadableError(err);
  }
}

function isDirectoryQuietly(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) {
      return false;
    }
    throw toTranscriptUnreadableError(err);
  }
}

function canonicalizeQuietly(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) {
      return resolve(filePath);
    }
    throw toTranscriptUnreadableError(err);
  }
}

function recordIfUnique(params: {
  readonly seen: Set<string>;
  readonly out: DiscoveredConversationFileWithRoot[];
  readonly format: OwnerQuoteConversationFormat;
  readonly filePath: string;
  readonly sessionId: string;
  readonly canonicalRoot: string;
}): void {
  const canonical = canonicalizeQuietly(params.filePath);
  if (params.seen.has(canonical)) {
    return;
  }
  params.seen.add(canonical);
  params.out.push({
    format: params.format,
    path: canonical,
    sessionId: params.sessionId,
    canonicalRoot: params.canonicalRoot,
  });
}

function collectProjectJsonlFiles(
  projectDir: string,
  canonicalRoot: string,
  seen: Set<string>,
  out: DiscoveredConversationFileWithRoot[],
): void {
  for (const fileEntry of readDirEntriesQuietly(projectDir)) {
    if (!fileEntry.name.endsWith(".jsonl")) {
      continue;
    }
    if (!fileEntry.isFile() && !fileEntry.isSymbolicLink()) {
      continue;
    }
    const candidate = join(projectDir, fileEntry.name);
    if (fileEntry.isSymbolicLink() && !isRegularFileQuietly(candidate)) {
      continue;
    }
    const sessionId = fileEntry.name.slice(0, -".jsonl".length);
    recordIfUnique({
      seen,
      out,
      format: "claude_code",
      filePath: candidate,
      sessionId,
      canonicalRoot,
    });
  }
}

/**
 * Discovers top-level Claude Code session files under `<root>/projects/<project>/*.jsonl`,
 * skipping nested `subagents/` directories.
 */
function discoverClaudeFilesInRoot(
  rootDir: string,
  canonicalRoot: string,
  seen: Set<string>,
  out: DiscoveredConversationFileWithRoot[],
): void {
  const projectsDir = join(rootDir, "projects");
  for (const projectEntry of readDirEntriesQuietly(projectsDir)) {
    if (!projectEntry.isDirectory() && !projectEntry.isSymbolicLink()) {
      continue;
    }
    collectProjectJsonlFiles(join(projectsDir, projectEntry.name), canonicalRoot, seen, out);
  }
}

/**
 * Discovers agy conversation transcripts under
 * `<root>/brain/<session>/.system_generated/logs/transcript.jsonl`.
 */
function discoverAgyFilesInRoot(
  rootDir: string,
  canonicalRoot: string,
  seen: Set<string>,
  out: DiscoveredConversationFileWithRoot[],
): void {
  const brainDir = join(rootDir, "brain");
  for (const sessionEntry of readDirEntriesQuietly(brainDir)) {
    if (!sessionEntry.isDirectory() && !sessionEntry.isSymbolicLink()) {
      continue;
    }
    const candidate = join(
      brainDir,
      sessionEntry.name,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (!isRegularFileQuietly(candidate)) {
      continue;
    }
    recordIfUnique({
      seen,
      out,
      format: "agy",
      filePath: candidate,
      sessionId: sessionEntry.name,
      canonicalRoot,
    });
  }
}

function discoverConversationFilesWithRoots(
  roots: readonly string[],
): readonly DiscoveredConversationFileWithRoot[] {
  const seen = new Set<string>();
  const out: DiscoveredConversationFileWithRoot[] = [];
  for (const rawRoot of roots) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const rootDir = resolve(trimmed);
    const canonicalRoot = canonicalizeWithExistingAncestor(rootDir);
    discoverClaudeFilesInRoot(rootDir, canonicalRoot, seen, out);
    discoverAgyFilesInRoot(rootDir, canonicalRoot, seen, out);
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/**
 * Discovers Claude Code and agy JSONL transcripts under the given root directories,
 * deduplicated by canonical path and sorted deterministically.
 */
export function discoverConversationFiles(
  roots: readonly string[],
): readonly DiscoveredConversationFile[] {
  return discoverConversationFilesWithRoots(roots).map(({ format, path, sessionId }) => ({
    format,
    path,
    sessionId,
  }));
}

function expandHomePrefix(rawPath: string, homeDir: string): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function createUniqueCanonicalDirList(): {
  readonly dirs: readonly string[];
  readonly push: (candidate: string) => void;
} {
  const seenCanonical = new Set<string>();
  const dirs: string[] = [];
  return {
    dirs,
    push: (candidate: string): void => {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) return;
      const resolved = resolve(trimmed);
      const canonical = canonicalizeWithExistingAncestor(resolved);
      if (seenCanonical.has(canonical)) return;
      seenCanonical.add(canonical);
      dirs.push(resolved);
    },
  };
}

function resolveAgySwapDataDirs(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): readonly string[] {
  const unique = createUniqueCanonicalDirList();
  const envAgySwapHome = readNonEmptyEnv(env, AGY_SWAP_HOME_ENV);
  if (envAgySwapHome !== undefined) {
    unique.push(expandHomePrefix(envAgySwapHome, homeDir));
  }
  if (platform === "darwin") {
    unique.push(join(homeDir, "Library", "Application Support", "agy-swap"));
  }
  unique.push(join(resolveXdgDataHome({ env, homeDir }), "agy-swap"));
  return unique.dirs;
}

function collectAgySwapSlotRoots(
  agySwapDir: string,
  pushUniqueRoot: (candidate: string) => void,
): void {
  const sessionsDir = join(agySwapDir, "sessions");
  for (const slotEntry of readDirEntriesQuietly(sessionsDir)) {
    if (!slotEntry.isDirectory() && !slotEntry.isSymbolicLink()) {
      continue;
    }
    const candidate = join(sessionsDir, slotEntry.name, "antigravity-cli");
    if (isDirectoryQuietly(candidate)) {
      pushUniqueRoot(candidate);
    }
  }
}

/**
 * Resolves the default conversation root directories for Claude Code and agy,
 * always including `<HOME>/.claude`, `CLAUDE_CONFIG_DIR` (when set and
 * canonically distinct), `<HOME>/.gemini/antigravity-cli`, existing
 * `$AGY_SWAP_GEMINI_DIR/antigravity-cli` (when `AGY_SWAP_GEMINI_DIR` is set),
 * and every distinct `agy-swap` `<dir>/sessions/<slot>/antigravity-cli` across
 * `AGY_SWAP_HOME`, macOS `Library/Application Support/agy-swap`, and
 * `<XDG_DATA_HOME>/agy-swap`.
 */
export function resolveDefaultOwnerQuoteRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const homeDir = resolveEffectiveHomeDir(env);
  const uniqueRoots = createUniqueCanonicalDirList();

  uniqueRoots.push(join(homeDir, ".claude"));
  const envClaudeRoot = readNonEmptyEnv(env, CLAUDE_CONFIG_DIR_ENV);
  if (envClaudeRoot !== undefined) {
    uniqueRoots.push(envClaudeRoot);
  }
  uniqueRoots.push(join(homeDir, ".gemini", "antigravity-cli"));

  const envAgySwapGeminiDir = readNonEmptyEnv(env, AGY_SWAP_GEMINI_DIR_ENV);
  if (envAgySwapGeminiDir !== undefined) {
    const preSwapCliDir = join(
      expandHomePrefix(envAgySwapGeminiDir, homeDir),
      "antigravity-cli",
    );
    if (isDirectoryQuietly(preSwapCliDir)) {
      uniqueRoots.push(preSwapCliDir);
    }
  }

  for (const agySwapDir of resolveAgySwapDataDirs(env, homeDir, platform)) {
    collectAgySwapSlotRoots(agySwapDir, uniqueRoots.push);
  }
  return uniqueRoots.dirs;
}

/**
 * Resolves the default local cache directory for the owner-quote hash index,
 * honoring `XDG_CACHE_HOME` per XDG Base Directory Spec.
 */
export function resolveDefaultOwnerQuoteCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveXdgCacheHome({ env }), "orca-board", "owner-quote");
}

/**
 * Resolves the default local exclude-list path under the account config
 * directory (`$XDG_CONFIG_HOME/orca-board/owner-quote-exclude.txt`, or
 * `~/.config/orca-board/owner-quote-exclude.txt` when unset or relative).
 */
export function resolveDefaultOwnerQuoteExcludeFile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveAccountConfigDir({ env }), EXCLUDE_LIST_FILENAME);
}
