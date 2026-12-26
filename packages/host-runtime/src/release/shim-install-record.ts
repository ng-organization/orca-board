import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fsyncFileOrDir } from "../files/atomic-fs.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

export const SHIM_INSTALL_RECORD_FILE_NAME = "install-record.json";
export const DEFAULT_MAX_SHIM_INSTALL_RECORD_BYTES = 16 * 1024;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const MAX_VERSION_LENGTH = 128;

export interface ShimInstallRecordEntry {
  readonly path: string;
  readonly sha256: string;
  readonly version: string;
  readonly digest: string;
}

export interface ShimInstallRecord {
  readonly version: 1;
  readonly shims: {
    readonly git: ShimInstallRecordEntry;
    readonly gh: ShimInstallRecordEntry;
  };
}

export type ReadShimInstallRecordResult =
  | { readonly ok: true; readonly path: string; readonly record: ShimInstallRecord }
  | {
      readonly ok: false;
      readonly kind: "missing" | "unreadable" | "invalid" | "too_large";
      readonly path: string;
      readonly detail: string;
    };

export function resolveShimInstallRecordPath(shimsDir: string): string {
  return join(shimsDir, SHIM_INSTALL_RECORD_FILE_NAME);
}

export function computeLauncherSha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function isValidShimReleaseVersion(version: string): boolean {
  if (version.length === 0 || version.length > MAX_VERSION_LENGTH) return false;
  if (version === "." || version === "..") return false;
  if (version.includes("/") || version.includes("\\")) return false;
  if (/[\0\r\n]/u.test(version)) return false;
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function parseEntry(raw: unknown, label: string): { readonly ok: true; readonly entry: ShimInstallRecordEntry } | { readonly ok: false; readonly detail: string } {
  if (!isPlainObject(raw)) return { ok: false, detail: `${label} is not an object` };
  if (!hasOnlyKeys(raw, ["path", "sha256", "version", "digest"])) {
    return { ok: false, detail: `${label} has unexpected keys` };
  }
  const { path, sha256, version, digest } = raw;
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path) || /[\0\r\n]/u.test(path)) {
    return { ok: false, detail: `${label}.path must be a safe absolute path` };
  }
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    return { ok: false, detail: `${label}.sha256 must be a 64-char lowercase hex string` };
  }
  if (typeof version !== "string" || !isValidShimReleaseVersion(version)) {
    return { ok: false, detail: `${label}.version is invalid` };
  }
  if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
    return { ok: false, detail: `${label}.digest must be a 64-char lowercase hex string` };
  }
  return { ok: true, entry: { path, sha256, version, digest } };
}

function parseShimInstallRecord(raw: unknown): { readonly ok: true; readonly record: ShimInstallRecord } | { readonly ok: false; readonly detail: string } {
  if (!isPlainObject(raw)) return { ok: false, detail: "record root is not an object" };
  if (!hasOnlyKeys(raw, ["version", "shims"])) return { ok: false, detail: "record has unexpected keys" };
  if (raw["version"] !== 1) return { ok: false, detail: "unsupported record version" };
  const shims = raw["shims"];
  if (!isPlainObject(shims)) return { ok: false, detail: "shims is not an object" };
  if (!hasOnlyKeys(shims, ["git", "gh"])) return { ok: false, detail: "shims has unexpected keys" };
  const git = parseEntry(shims["git"], "shims.git");
  if (!git.ok) return git;
  const gh = parseEntry(shims["gh"], "shims.gh");
  if (!gh.ok) return gh;
  return {
    ok: true,
    record: { version: 1, shims: { git: git.entry, gh: gh.entry } },
  };
}

function shimInstallRecordEntriesEqual(a: ShimInstallRecordEntry, b: ShimInstallRecordEntry): boolean {
  return a.path === b.path && a.sha256 === b.sha256 && a.version === b.version && a.digest === b.digest;
}

export function shimInstallRecordsEqual(a: ShimInstallRecord, b: ShimInstallRecord): boolean {
  return (
    shimInstallRecordEntriesEqual(a.shims.git, b.shims.git) &&
    shimInstallRecordEntriesEqual(a.shims.gh, b.shims.gh)
  );
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

type BoundedRecordRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly kind: "invalid" | "too_large"; readonly detail: string };

async function readHandleWithinLimit(
  recordPath: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<BoundedRecordRead> {
  const handle = await open(recordPath, "r");
  try {
    const openedInfo = await handle.stat();
    if (!openedInfo.isFile()) {
      return { ok: false, kind: "invalid", detail: "record path is not a regular file" };
    }
    if (openedInfo.size > maxBytes) {
      return { ok: false, kind: "too_large", detail: `record exceeds ${String(maxBytes)} bytes` };
    }
    const chunkBuf = Buffer.alloc(Math.min(maxBytes + 1, 4096));
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const remaining = maxBytes + 1 - total;
      const { bytesRead } = await handle.read(chunkBuf, 0, Math.min(chunkBuf.length, remaining), total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { ok: false, kind: "too_large", detail: `record exceeds ${String(maxBytes)} bytes` };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function readRecordText(
  recordPath: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly ok: true; readonly text: string } | Extract<ReadShimInstallRecordResult, { readonly ok: false }>> {
  try {
    const info = await lstat(recordPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return { ok: false, kind: "invalid", path: recordPath, detail: "record path is not a regular file" };
    }
    if (info.size > maxBytes) {
      return { ok: false, kind: "too_large", path: recordPath, detail: `record exceeds ${String(maxBytes)} bytes` };
    }
    const read = await readHandleWithinLimit(recordPath, maxBytes, signal);
    return read.ok ? read : { ok: false, kind: read.kind, path: recordPath, detail: read.detail };
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    if (isEnoent(err)) {
      return { ok: false, kind: "missing", path: recordPath, detail: `${SHIM_INSTALL_RECORD_FILE_NAME} not found` };
    }
    return { ok: false, kind: "unreadable", path: recordPath, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function readShimInstallRecord(
  shimsDir: string,
  options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
): Promise<ReadShimInstallRecordResult> {
  const recordPath = resolveShimInstallRecordPath(shimsDir);
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_SHIM_INSTALL_RECORD_BYTES;
  options?.signal?.throwIfAborted();

  const rawRead = await readRecordText(recordPath, maxBytes, options?.signal);
  if (!rawRead.ok) return rawRead;

  let parsedJson: unknown;
  try {
    const [{ parseJson }, { z }] = await Promise.all([
      import("@orca-board/contract"),
      import("zod"),
    ]);
    parsedJson = parseJson(rawRead.text, z.unknown());
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    return { ok: false, kind: "invalid", path: recordPath, detail: err instanceof Error ? err.message : String(err) };
  }
  const validated = parseShimInstallRecord(parsedJson);
  if (!validated.ok) {
    return { ok: false, kind: "invalid", path: recordPath, detail: validated.detail };
  }
  return { ok: true, path: recordPath, record: validated.record };
}

/**
 * Atomically writes `<shimsDir>/install-record.json`:
 * same-directory temp file -> fsync -> chmod -> rename -> directory fsync.
 */
export async function writeShimInstallRecordAtomic(
  shimsDir: string,
  record: ShimInstallRecord,
): Promise<string> {
  const validated = parseShimInstallRecord(record);
  if (!validated.ok) {
    throw new Error(`Invalid shim install record: ${validated.detail}`);
  }
  const recordPath = resolveShimInstallRecordPath(shimsDir);
  assertNotOwnerCopyInIsolatedRun({ dirs: [shimsDir], files: [recordPath] });
  const dirPath = dirname(recordPath);
  await mkdir(dirPath, { recursive: true, mode: 0o755 });
  const tmpPath = join(dirPath, `.${SHIM_INSTALL_RECORD_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(validated.record, null, 2)}\n`;
  try {
    const handle = await open(tmpPath, "w", 0o644);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmpPath, 0o644);
    await rename(tmpPath, recordPath);
    fsyncFileOrDir(dirPath, true);
    return recordPath;
  } catch (err: unknown) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}
