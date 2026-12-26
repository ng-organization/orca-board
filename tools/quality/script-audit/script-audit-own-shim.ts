import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  computeSnapshotDigest,
  isValidShimReleaseVersion,
  readShimInstallRecord,
  resolveShimInstallRecordPath,
  resolveShimsInstallDir,
  type ReadShimInstallRecordResult,
  type ShimInstallRecordEntry,
  type SnapshotDigestLimits,
  type SnapshotDigestResult,
  type SnapshotIntegrityMessages,
  type SnapshotLimitExceeded,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { formatUnknownError, isEnoentError } from "../check-shared.ts";
import type { ScannedScript } from "./script-audit-scan.ts";

type ShimKind = "git" | "gh";

export interface OwnShimVerifierOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}

export type OwnShimCheckResult =
  | { readonly kind: "not_shim" }
  | { readonly kind: "valid" }
  | { readonly kind: "tampered"; readonly detail: string };

export interface OwnShimVerifier {
  readonly isRecordedPath: (filePath: string, signal?: AbortSignal) => Promise<boolean>;
  readonly verify: (script: ScannedScript, signal?: AbortSignal) => Promise<OwnShimCheckResult>;
}

/** 正常生成的替身只有几 KB；超过这个大小不再整份读进内存。 */
const MAX_SHIM_FILE_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;

const SNAPSHOT_LIMITS: SnapshotDigestLimits = {
  maxFiles: 256,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
};

function formatSnapshotLimitExceeded(reason: SnapshotLimitExceeded): string {
  switch (reason.kind) {
    case "max_files":
      return `快照文件数超过上限（最多 ${String(reason.maxFiles)} 个）`;
    case "max_file_bytes":
      return `快照文件超过大小上限（${reason.rel} 超过 ${String(reason.maxFileBytes)} 字节）`;
    case "max_total_bytes":
      return `快照总大小超过上限（超过 ${String(reason.maxTotalBytes)} 字节）`;
  }
}

const ZH_SNAPSHOT_MESSAGES: SnapshotIntegrityMessages = {
  disallowedSymlink: (rel) => `快照目录包含非法符号链接：${rel}`,
  disallowedFileType: (rel) => `快照目录包含非法文件类型：${rel}`,
  notRegularDirectory: "快照路径不是普通目录",
  readFailed: (detail) => `读取快照目录失败（${detail}）`,
  missingRequiredFile: (req) => `快照缺少核心文件：${req}`,
  limitExceeded: formatSnapshotLimitExceeded,
};

const OWN_SHIM_VERSION_RE = /(?:^|\n)ORCA_BOARD_SHIM_VERSION='([^'\0\r\n]*)'/u;
const OWN_SHIM_DIGEST_RE = /(?:^|\n)ORCA_BOARD_SHIM_DIGEST='([^'\0\r\n]*)'/u;
const OWN_SHIM_SELF_RE: Readonly<Record<ShimKind, RegExp>> = {
  git: /(?:^|\n)ORCA_BOARD_GIT_SHIM='/u,
  gh: /(?:^|\n)ORCA_BOARD_GH_SHIM='/u,
};

const ManifestSchema = z.object({ version: z.string() });

type SnapshotVerification =
  | { readonly ok: true; readonly digest: string; readonly version: string }
  | { readonly ok: false; readonly reason: string };

type CandidateRead =
  | { readonly kind: "ok"; readonly content: string; readonly sha256: string }
  | { readonly kind: "too_large"; readonly prefix: string }
  | { readonly kind: "not_regular" };

function tampered(detail: string): OwnShimCheckResult {
  return { kind: "tampered", detail };
}

function shimKindOf(filePath: string): ShimKind | null {
  const name = basename(filePath);
  return name === "git" || name === "gh" ? name : null;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function looksLikeOwnShim(kind: ShimKind, content: string): boolean {
  let matched = 0;
  if (OWN_SHIM_VERSION_RE.test(content)) matched += 1;
  if (OWN_SHIM_DIGEST_RE.test(content)) matched += 1;
  if (OWN_SHIM_SELF_RE[kind].test(content)) matched += 1;
  return matched >= 2;
}

async function readHandleBounded(
  handle: Awaited<ReturnType<typeof open>>,
  initialExceeded: boolean,
  maxBytes: number,
  signal: AbortSignal | undefined,
  hashContent: boolean,
): Promise<CandidateRead> {
  const chunkBuf = Buffer.alloc(Math.min(maxBytes + 1, READ_CHUNK_BYTES));
  const chunks: Buffer[] = [];
  const hash = hashContent ? createHash("sha256") : null;
  let total = 0;
  let exceeded = initialExceeded;
  for (;;) {
    signal?.throwIfAborted();
    const remaining = maxBytes - total;
    const readSize = Math.min(chunkBuf.length, exceeded ? remaining : remaining + 1);
    if (readSize <= 0) break;
    const { bytesRead } = await handle.read(chunkBuf, 0, readSize, total);
    if (bytesRead === 0) break;
    const allowed = Math.min(bytesRead, remaining);
    if (allowed > 0) {
      const slice = Buffer.from(chunkBuf.subarray(0, allowed));
      chunks.push(slice);
      hash?.update(slice);
      total += allowed;
    }
    if (bytesRead > remaining) {
      exceeded = true;
      break;
    }
  }
  const text = Buffer.concat(chunks, total).toString("utf8");
  return exceeded
    ? { kind: "too_large", prefix: text }
    : { kind: "ok", content: text, sha256: hash?.digest("hex") ?? "" };
}

async function readBoundedBytes(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
  hashContent: boolean,
): Promise<CandidateRead> {
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) return { kind: "not_regular" };
  const handle = await open(filePath, "r");
  try {
    const openedInfo = await handle.stat();
    if (!openedInfo.isFile()) return { kind: "not_regular" };
    return await readHandleBounded(handle, openedInfo.size > maxBytes, maxBytes, signal, hashContent);
  } finally {
    await handle.close();
  }
}

type ExistingFilePathResult =
  | { readonly ok: true; readonly canonical: string | null }
  | { readonly ok: false; readonly reason: string };

type RecordedPathResult =
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly reason: string };

async function canonicalizeExistingFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<ExistingFilePathResult> {
  try {
    signal?.throwIfAborted();
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return { ok: true, canonical: null };
    return { ok: true, canonical: await realpath(filePath) };
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    if (isEnoentError(err)) return { ok: true, canonical: null };
    return { ok: false, reason: formatUnknownError(err) };
  }
}

async function canonicalizeRecordedPath(recordedPath: string): Promise<RecordedPathResult> {
  try {
    return { ok: true, canonical: await realpath(recordedPath) };
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    if (isEnoentError(err)) return { ok: true, canonical: resolve(recordedPath) };
    return { ok: false, reason: formatUnknownError(err) };
  }
}

async function resolveTrustedReleaseDir(shimsDir: string, version: string): Promise<{ readonly ok: true; readonly releaseDir: string } | { readonly ok: false; readonly reason: string }> {
  if (!isValidShimReleaseVersion(version)) {
    return { ok: false, reason: "安装记录里的版本格式不对" };
  }
  const releasesRoot = resolve(shimsDir, "releases");
  const releaseDir = resolve(releasesRoot, version);
  if (dirname(releaseDir) !== releasesRoot) {
    return { ok: false, reason: "安装记录里的快照路径越界" };
  }
  try {
    const rootInfo = await lstat(releasesRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { ok: false, reason: "快照根目录不是普通目录" };
    }
    const releaseInfo = await lstat(releaseDir);
    if (releaseInfo.isSymbolicLink() || !releaseInfo.isDirectory()) {
      return { ok: false, reason: "快照路径不是普通目录" };
    }
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    if (isEnoentError(err)) return { ok: false, reason: "快照目录不存在" };
    return { ok: false, reason: `读取快照目录失败（${formatUnknownError(err)}）` };
  }
  return { ok: true, releaseDir };
}

async function verifySnapshotDir(
  shimsDir: string,
  version: string,
  signal?: AbortSignal,
): Promise<SnapshotVerification> {
  const resolved = await resolveTrustedReleaseDir(shimsDir, version);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  let digestResult: SnapshotDigestResult;
  try {
    digestResult = await computeSnapshotDigest(resolved.releaseDir, {
      limits: SNAPSHOT_LIMITS,
      messages: ZH_SNAPSHOT_MESSAGES,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return { ok: false, reason: `读取快照目录失败（${formatUnknownError(err)}）` };
  }
  if (!digestResult.ok) return { ok: false, reason: digestResult.reason };

  let manifestLoaded: CandidateRead;
  try {
    manifestLoaded = await readBoundedBytes(join(resolved.releaseDir, "manifest.json"), MAX_MANIFEST_BYTES, signal, false);
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return { ok: false, reason: `读取快照清单失败（${formatUnknownError(err)}）` };
  }
  if (manifestLoaded.kind !== "ok") {
    return { ok: false, reason: manifestLoaded.kind === "too_large" ? "快照清单过大" : "快照清单不是普通文件" };
  }
  try {
    const manifest = parseJson(manifestLoaded.content, ManifestSchema);
    return { ok: true, digest: digestResult.digest, version: manifest.version };
  } catch {
    return { ok: false, reason: "快照清单格式不对" };
  }
}

function describeRecordFailure(result: Extract<ReadShimInstallRecordResult, { readonly ok: false }>): string {
  switch (result.kind) {
    case "missing":
      return "没有安装记录，无法核对，请重新安装替身";
    case "too_large":
      return "安装记录过大，无法核对，请重新安装替身";
    case "invalid":
      return "安装记录格式不对，请重新安装替身";
    case "unreadable":
      return `读取安装记录失败（${result.detail}）`;
  }
}

function matchesRecordedMetadata(content: string, entry: ShimInstallRecordEntry): boolean {
  const version = OWN_SHIM_VERSION_RE.exec(content)?.[1];
  const digest = OWN_SHIM_DIGEST_RE.exec(content)?.[1];
  return version === entry.version && digest === entry.digest;
}

async function verifyRecordedLauncher(params: {
  readonly filePath: string;
  readonly shimsDir: string;
  readonly entry: ShimInstallRecordEntry;
  readonly getSnapshot: (version: string, signal?: AbortSignal) => Promise<SnapshotVerification>;
  readonly signal: AbortSignal | undefined;
}): Promise<OwnShimCheckResult> {
  let loaded: CandidateRead;
  try {
    loaded = await readBoundedBytes(params.filePath, MAX_SHIM_FILE_BYTES, params.signal, true);
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return tampered(`读取替身失败（${formatUnknownError(err)}）`);
  }
  if (loaded.kind === "too_large") return tampered("文件过大");
  if (loaded.kind === "not_regular") return tampered("不是普通文件");
  if (loaded.sha256 !== params.entry.sha256) return tampered("启动文件摘要对不上");
  if (!matchesRecordedMetadata(loaded.content, params.entry)) return tampered("版本或快照摘要与安装记录对不上");

  params.signal?.throwIfAborted();
  const snapshot = await params.getSnapshot(params.entry.version, params.signal);
  if (!snapshot.ok) return tampered(snapshot.reason);
  if (snapshot.digest !== params.entry.digest) return tampered("快照摘要对不上");
  if (snapshot.version !== params.entry.version) return tampered("快照版本对不上");
  return { kind: "valid" };
}

async function verifyUnrecordedCandidate(
  kind: ShimKind,
  filePath: string,
  failureDetail: string,
  signal: AbortSignal | undefined,
): Promise<OwnShimCheckResult> {
  let loaded: CandidateRead;
  try {
    loaded = await readBoundedBytes(filePath, MAX_SHIM_FILE_BYTES, signal, false);
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return { kind: "not_shim" };
  }
  if (loaded.kind === "not_regular") return { kind: "not_shim" };
  const text = loaded.kind === "ok" ? loaded.content : loaded.prefix;
  return looksLikeOwnShim(kind, text) ? tampered(failureDetail) : { kind: "not_shim" };
}

async function verifyAgainstRecord(params: {
  readonly kind: ShimKind;
  readonly filePath: string;
  readonly shimsDir: string;
  readonly entry: ShimInstallRecordEntry;
  readonly getCanonicalRecordedPath: (kind: ShimKind, recordedPath: string) => Promise<RecordedPathResult>;
  readonly getSnapshot: (version: string, signal?: AbortSignal) => Promise<SnapshotVerification>;
  readonly signal: AbortSignal | undefined;
}): Promise<OwnShimCheckResult> {
  const [actualCanonical, recordedCanonical] = await Promise.all([
    canonicalizeExistingFile(params.filePath, params.signal),
    params.getCanonicalRecordedPath(params.kind, params.entry.path),
  ]);
  const isSameRawPath = resolve(params.filePath) === resolve(params.entry.path);
  if (!recordedCanonical.ok) {
    const detail = `安装记录登记的位置读不了（${recordedCanonical.reason}）`;
    return isSameRawPath
      ? tampered(detail)
      : verifyUnrecordedCandidate(params.kind, params.filePath, detail, params.signal);
  }
  if (!actualCanonical.ok) {
    return tampered(`读取替身路径失败（${actualCanonical.reason}）`);
  }
  const matchesPath =
    isSameRawPath || (actualCanonical.canonical !== null && actualCanonical.canonical === recordedCanonical.canonical);
  if (!matchesPath) {
    return verifyUnrecordedCandidate(params.kind, params.filePath, "不在安装记录登记的位置", params.signal);
  }
  return verifyRecordedLauncher({
    filePath: params.filePath,
    shimsDir: params.shimsDir,
    entry: params.entry,
    getSnapshot: params.getSnapshot,
    signal: params.signal,
  });
}

async function loadRecordSafely(shimsDir: string, signal?: AbortSignal): Promise<ReadShimInstallRecordResult> {
  try {
    return await readShimInstallRecord(shimsDir, signal !== undefined ? { signal } : undefined);
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return {
      ok: false,
      kind: "unreadable",
      path: resolveShimInstallRecordPath(shimsDir),
      detail: formatUnknownError(err),
    };
  }
}

/**
 * 核对文件是不是由 tools/install-shims.ts 或 orca setup / upgrade 安装、且一个字没被改过的自家 git / gh 替身。
 * 以账号替身安装目录里的 install-record.json 为准；没有记录、记录损坏、路径或摘要对不上，一律照列「替身被改过」，
 * 且绝不依据被查文件里写的路径去遍历外部目录。
 */
export function createOwnShimVerifier(options: OwnShimVerifierOptions): OwnShimVerifier {
  const shimsDir = resolveShimsInstallDir(options);
  let recordPromise: Promise<ReadShimInstallRecordResult> | undefined;
  const canonicalRecordedPaths = new Map<ShimKind, Promise<RecordedPathResult>>();
  const snapshotCache = new Map<string, Promise<SnapshotVerification>>();

  const getRecord = (signal?: AbortSignal): Promise<ReadShimInstallRecordResult> => {
    recordPromise ??= loadRecordSafely(shimsDir, signal);
    return recordPromise;
  };
  const getCanonicalRecordedPath = (kind: ShimKind, recordedPath: string): Promise<RecordedPathResult> => {
    const cached = canonicalRecordedPaths.get(kind);
    if (cached !== undefined) return cached;
    const pending = canonicalizeRecordedPath(recordedPath);
    canonicalRecordedPaths.set(kind, pending);
    return pending;
  };
  const getSnapshot = (version: string, signal?: AbortSignal): Promise<SnapshotVerification> => {
    const cached = snapshotCache.get(version);
    if (cached !== undefined) return cached;
    const pending = verifySnapshotDir(shimsDir, version, signal);
    snapshotCache.set(version, pending);
    return pending;
  };

  const isRecordedPath = async (filePath: string, signal?: AbortSignal): Promise<boolean> => {
    const kind = shimKindOf(filePath);
    if (kind === null) return false;
    signal?.throwIfAborted();
    const recordResult = await getRecord(signal);
    if (!recordResult.ok) return false;
    const entry = recordResult.record.shims[kind];
    if (resolve(filePath) === resolve(entry.path)) return true;
    const [actualCanonical, recordedCanonical] = await Promise.all([
      canonicalizeExistingFile(filePath, signal),
      getCanonicalRecordedPath(kind, entry.path),
    ]);
    return (
      actualCanonical.ok &&
      recordedCanonical.ok &&
      actualCanonical.canonical !== null &&
      actualCanonical.canonical === recordedCanonical.canonical
    );
  };

  const verify = async (script: ScannedScript, signal?: AbortSignal): Promise<OwnShimCheckResult> => {
    const kind = shimKindOf(script.path);
    if (kind === null) return { kind: "not_shim" };
    signal?.throwIfAborted();

    const recordResult = await getRecord(signal);
    if (!recordResult.ok) {
      return verifyUnrecordedCandidate(kind, script.path, describeRecordFailure(recordResult), signal);
    }

    return verifyAgainstRecord({
      kind,
      filePath: script.path,
      shimsDir,
      entry: recordResult.record.shims[kind],
      getCanonicalRecordedPath,
      getSnapshot,
      signal,
    });
  };

  return { isRecordedPath, verify };
}
