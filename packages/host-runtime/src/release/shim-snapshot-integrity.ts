import { createHash } from "node:crypto";
import { chmod, lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

export const REQUIRED_SNAPSHOT_FILES: readonly string[] = [
  "check-git-push.mjs",
  "check-outbound-github.mjs",
  "git-push-hooks/pre-push",
  "manifest.json",
];

const EXECUTABLE_SNAPSHOT_FILES: ReadonlySet<string> = new Set([
  "git-push-hooks/pre-push",
]);

const HASH_CHUNK_BYTES = 64 * 1024;

export interface SnapshotDigestLimits {
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
}

export type SnapshotLimitExceeded =
  | { readonly kind: "max_files"; readonly maxFiles: number }
  | { readonly kind: "max_file_bytes"; readonly rel: string; readonly maxFileBytes: number }
  | { readonly kind: "max_total_bytes"; readonly maxTotalBytes: number };

export interface SnapshotIntegrityMessages {
  readonly disallowedSymlink: (rel: string) => string;
  readonly disallowedFileType: (rel: string) => string;
  readonly notRegularDirectory: string;
  readonly readFailed: (detail: string) => string;
  readonly missingRequiredFile: (req: string) => string;
  readonly limitExceeded?: (reason: SnapshotLimitExceeded) => string;
}

function formatDefaultLimitDetail(reason: SnapshotLimitExceeded): string {
  switch (reason.kind) {
    case "max_files":
      return `file count > ${String(reason.maxFiles)}`;
    case "max_file_bytes":
      return `${reason.rel} size > ${String(reason.maxFileBytes)} bytes`;
    case "max_total_bytes":
      return `total size > ${String(reason.maxTotalBytes)} bytes`;
  }
}

const DEFAULT_SNAPSHOT_MESSAGES: SnapshotIntegrityMessages = {
  disallowedSymlink: (rel) => `snapshot directory contains disallowed symlink: ${rel}`,
  disallowedFileType: (rel) => `snapshot directory contains disallowed file type: ${rel}`,
  notRegularDirectory: "snapshot path is not a regular directory",
  readFailed: (detail) => `failed to read snapshot directory (${detail})`,
  missingRequiredFile: (req) => `snapshot missing required file: ${req}`,
  limitExceeded: (reason) => `snapshot exceeds limit (${formatDefaultLimitDetail(reason)})`,
};

export type SnapshotDigestResult =
  | { readonly ok: true; readonly digest: string; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: string };

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function formatLimitExceeded(messages: SnapshotIntegrityMessages, reason: SnapshotLimitExceeded): string {
  const formatter = messages.limitExceeded ?? DEFAULT_SNAPSHOT_MESSAGES.limitExceeded;
  return formatter !== undefined ? formatter(reason) : formatDefaultLimitDetail(reason);
}

interface CollectState {
  readonly files: string[];
  readonly dirs: string[];
  readonly messages: SnapshotIntegrityMessages;
  readonly limits: SnapshotDigestLimits | undefined;
  readonly signal: AbortSignal | undefined;
  totalBytes: number;
}

function checkAndRecordFileEntry(rel: string, fileSize: number, state: CollectState): string | null {
  if (state.limits?.maxFiles !== undefined && state.files.length >= state.limits.maxFiles) {
    return formatLimitExceeded(state.messages, { kind: "max_files", maxFiles: state.limits.maxFiles });
  }
  if (state.limits?.maxFileBytes !== undefined && fileSize > state.limits.maxFileBytes) {
    return formatLimitExceeded(state.messages, { kind: "max_file_bytes", rel, maxFileBytes: state.limits.maxFileBytes });
  }
  state.totalBytes += fileSize;
  if (state.limits?.maxTotalBytes !== undefined && state.totalBytes > state.limits.maxTotalBytes) {
    return formatLimitExceeded(state.messages, { kind: "max_total_bytes", maxTotalBytes: state.limits.maxTotalBytes });
  }
  state.files.push(rel);
  return null;
}

async function collectSnapshotEntries(
  rootDir: string,
  relPrefix: string,
  state: CollectState,
): Promise<string | null> {
  state.signal?.throwIfAborted();
  const currentDir = relPrefix.length > 0 ? join(rootDir, relPrefix) : rootDir;
  const entries = await readdir(currentDir);
  for (const name of entries.sort(compareCodeUnits)) {
    state.signal?.throwIfAborted();
    const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
    const info = await lstat(join(rootDir, rel));
    if (info.isSymbolicLink()) return state.messages.disallowedSymlink(rel);
    if (info.isDirectory()) {
      state.dirs.push(rel);
      const err = await collectSnapshotEntries(rootDir, rel, state);
      if (err !== null) return err;
      continue;
    }
    if (!info.isFile()) return state.messages.disallowedFileType(rel);
    const limitErr = checkAndRecordFileEntry(rel, info.size, state);
    if (limitErr !== null) return limitErr;
  }
  return null;
}

async function hashFileStreaming(params: {
  readonly filePath: string;
  readonly rel: string;
  readonly hash: ReturnType<typeof createHash>;
  readonly buffer: Buffer;
  readonly messages: SnapshotIntegrityMessages;
  readonly limits: SnapshotDigestLimits | undefined;
  readonly signal: AbortSignal | undefined;
  readonly readBudget: { totalBytes: number };
}): Promise<string | null> {
  const handle = await open(params.filePath, "r");
  try {
    let fileBytes = 0;
    let position = 0;
    for (;;) {
      params.signal?.throwIfAborted();
      const { bytesRead } = await handle.read(params.buffer, 0, params.buffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      fileBytes += bytesRead;
      params.readBudget.totalBytes += bytesRead;
      if (params.limits?.maxFileBytes !== undefined && fileBytes > params.limits.maxFileBytes) {
        return formatLimitExceeded(params.messages, { kind: "max_file_bytes", rel: params.rel, maxFileBytes: params.limits.maxFileBytes });
      }
      if (params.limits?.maxTotalBytes !== undefined && params.readBudget.totalBytes > params.limits.maxTotalBytes) {
        return formatLimitExceeded(params.messages, { kind: "max_total_bytes", maxTotalBytes: params.limits.maxTotalBytes });
      }
      params.hash.update(params.buffer.subarray(0, bytesRead));
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function hashAllSnapshotFiles(params: {
  readonly releaseDir: string;
  readonly sortedFiles: readonly string[];
  readonly messages: SnapshotIntegrityMessages;
  readonly limits: SnapshotDigestLimits | undefined;
  readonly signal: AbortSignal | undefined;
}): Promise<SnapshotDigestResult> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
  const readBudget = { totalBytes: 0 };
  try {
    for (const rel of params.sortedFiles) {
      params.signal?.throwIfAborted();
      hash.update(rel);
      hash.update("\0");
      const limitErr = await hashFileStreaming({
        filePath: join(params.releaseDir, rel),
        rel,
        hash,
        buffer,
        messages: params.messages,
        limits: params.limits,
        signal: params.signal,
        readBudget,
      });
      if (limitErr !== null) return { ok: false, reason: limitErr };
      hash.update("\0");
    }
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: params.messages.readFailed(detail) };
  }
  return { ok: true, digest: hash.digest("hex"), files: params.sortedFiles };
}

export async function computeSnapshotDigest(
  releaseDir: string,
  options?: {
    readonly requireManifest?: boolean;
    readonly messages?: SnapshotIntegrityMessages;
    readonly signal?: AbortSignal;
    readonly limits?: SnapshotDigestLimits;
  },
): Promise<SnapshotDigestResult> {
  const messages = options?.messages ?? DEFAULT_SNAPSHOT_MESSAGES;
  const state: CollectState = {
    files: [],
    dirs: [],
    messages,
    limits: options?.limits,
    signal: options?.signal,
    totalBytes: 0,
  };
  try {
    options?.signal?.throwIfAborted();
    const rootInfo = await lstat(releaseDir);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      return { ok: false, reason: messages.notRegularDirectory };
    }
    const walkErr = await collectSnapshotEntries(releaseDir, "", state);
    if (walkErr !== null) return { ok: false, reason: walkErr };
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: messages.readFailed(detail) };
  }

  const fileSet = new Set(state.files);
  const required =
    options?.requireManifest === false
      ? REQUIRED_SNAPSHOT_FILES.filter((item) => item !== "manifest.json")
      : REQUIRED_SNAPSHOT_FILES;
  for (const req of required) {
    if (!fileSet.has(req)) {
      return { ok: false, reason: messages.missingRequiredFile(req) };
    }
  }

  return hashAllSnapshotFiles({
    releaseDir,
    sortedFiles: [...state.files].sort(compareCodeUnits),
    messages,
    limits: options?.limits,
    signal: options?.signal,
  });
}

export async function lockSnapshotReadonly(
  releaseDir: string,
  messages: SnapshotIntegrityMessages = DEFAULT_SNAPSHOT_MESSAGES,
): Promise<void> {
  const state: CollectState = {
    files: [],
    dirs: [],
    messages,
    limits: undefined,
    signal: undefined,
    totalBytes: 0,
  };
  const walkErr = await collectSnapshotEntries(releaseDir, "", state);
  if (walkErr !== null) throw new Error(walkErr);
  for (const rel of state.files) {
    const mode = EXECUTABLE_SNAPSHOT_FILES.has(rel) ? 0o555 : 0o444;
    await chmod(join(releaseDir, rel), mode);
  }
  const deepestFirst = [...state.dirs].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const rel of deepestFirst) {
    await chmod(join(releaseDir, rel), 0o555);
  }
  await chmod(releaseDir, 0o555);
}

export async function verifySnapshotReadonlyPermissions(releaseDir: string): Promise<boolean> {
  const state: CollectState = {
    files: [],
    dirs: [],
    messages: DEFAULT_SNAPSHOT_MESSAGES,
    limits: undefined,
    signal: undefined,
    totalBytes: 0,
  };
  try {
    const rootInfo = await lstat(releaseDir);
    if (!rootInfo.isDirectory() || (rootInfo.mode & 0o222) !== 0) return false;
    const walkErr = await collectSnapshotEntries(releaseDir, "", state);
    if (walkErr !== null) return false;
    for (const rel of state.dirs) {
      if (((await lstat(join(releaseDir, rel))).mode & 0o222) !== 0) return false;
    }
    for (const rel of state.files) {
      if (((await lstat(join(releaseDir, rel))).mode & 0o222) !== 0) return false;
    }
    return true;
  } catch (err: unknown) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

export async function unlockTreeWritable(rootDir: string): Promise<void> {
  let rootInfo;
  try {
    rootInfo = await lstat(rootDir);
  } catch (err: unknown) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (rootInfo.isSymbolicLink()) return;
  if (!rootInfo.isDirectory()) {
    // Hard links share an inode; unlinking only needs a writable parent dir.
    if (rootInfo.nlink > 1) return;
    await chmod(rootDir, (rootInfo.mode & 0o777) | 0o600);
    return;
  }
  await chmod(rootDir, 0o700);
  for (const name of await readdir(rootDir)) {
    await unlockTreeWritable(join(rootDir, name));
  }
}
