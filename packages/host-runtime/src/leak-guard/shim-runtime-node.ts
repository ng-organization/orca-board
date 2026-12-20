import { randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeToolVersion } from "../release/dependency-checks.ts";

const HARDLINK_FALLBACK_CODES: ReadonlySet<string> = new Set([
  "EXDEV",
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "EMLINK",
]);
const LIBNODE_SHARED_RE = /^libnode(?:\.[A-Za-z0-9_-]+)*\.(?:dylib|so(?:\.[0-9]+)*)$/u;

function isErrnoInSet(err: unknown, codes: ReadonlySet<string>): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    codes.has(err.code)
  );
}

async function fsyncFilePath(filePath: string): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function fsyncDirectoryPath(dirPath: string): Promise<void> {
  const handle = await open(dirPath, "r");
  try {
    await handle.sync();
  } catch (err: unknown) {
    if (!isErrnoInSet(err, new Set(["EINVAL", "ENOTSUP", "EISDIR", "EBADF"]))) {
      throw err;
    }
  } finally {
    await handle.close();
  }
}

export async function writeFileAtomicIfChanged(
  filePath: string,
  content: string,
  mode: number,
): Promise<boolean> {
  if (existsSync(filePath)) {
    const info = lstatSync(filePath);
    if (info.isFile() && (info.mode & 0o777) === mode && (await readFile(filePath, "utf8")) === content) {
      return false;
    }
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o755 });
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode });
    await chmod(tmpPath, mode);
    await fsyncFilePath(tmpPath);
    await rename(tmpPath, filePath);
    await fsyncDirectoryPath(dirname(filePath));
    return true;
  } catch (err: unknown) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

export async function copyFileAtomicIfChanged(
  srcPath: string,
  destPath: string,
  mode: number,
): Promise<boolean> {
  const srcBytes = await readFile(srcPath);
  if (existsSync(destPath)) {
    const info = lstatSync(destPath);
    if (info.isFile() && (info.mode & 0o777) === mode && (await readFile(destPath)).equals(srcBytes)) {
      return false;
    }
  }
  await mkdir(dirname(destPath), { recursive: true, mode: 0o755 });
  const tmpPath = `${destPath}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await copyFile(srcPath, tmpPath);
    await chmod(tmpPath, mode);
    await fsyncFilePath(tmpPath);
    await rename(tmpPath, destPath);
    await fsyncDirectoryPath(dirname(destPath));
    return true;
  } catch (err: unknown) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

async function readOptionalJsonNodeVersion(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const NodeVersionSchema = z.looseObject({ nodeVersion: z.string().min(1).optional() });
  try {
    const parsed = parseJson(await readFile(filePath, "utf8"), NodeVersionSchema);
    const ver = parsed.nodeVersion !== undefined ? normalizeToolVersion(parsed.nodeVersion) : "";
    return ver.length > 0 ? ver : null;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

export async function resolveShimRuntimeNodeVersion(params: {
  readonly explicitNodeVersion?: string | null;
  readonly snapshotSourceDir: string;
  readonly installRoot: string;
  readonly realSrcNode: string;
  readonly probeNodeVersion?: (nodePath: string) => Promise<string | null>;
}): Promise<string> {
  if (params.explicitNodeVersion !== undefined && params.explicitNodeVersion !== null) {
    const direct = normalizeToolVersion(params.explicitNodeVersion);
    if (direct.length > 0) return direct;
  }
  const siblingVerDir = dirname(dirname(params.snapshotSourceDir));
  for (const candidate of [
    join(siblingVerDir, "release-metadata.json"),
    join(params.snapshotSourceDir, "manifest.json"),
    join(params.installRoot, "current", "release-metadata.json"),
  ]) {
    const found = await readOptionalJsonNodeVersion(candidate);
    if (found !== null) return found;
  }
  if (params.probeNodeVersion !== undefined) {
    const probed = await params.probeNodeVersion(params.realSrcNode);
    const normalized = probed !== null ? normalizeToolVersion(probed) : "";
    if (normalized.length > 0) return normalized;
  }
  return normalizeToolVersion(process.versions.node);
}

export async function buildShimManifestWithNodeVersion(
  rawManifestText: string,
  nodeVersion: string,
): Promise<string> {
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const record = parseJson(rawManifestText, z.record(z.string(), z.unknown()));
  const existingVer =
    typeof record["nodeVersion"] === "string"
      ? normalizeToolVersion(record["nodeVersion"])
      : "";
  return existingVer === nodeVersion
    ? rawManifestText
    : `${JSON.stringify({ ...record, nodeVersion })}\n`;
}

async function isAlreadyMatchingRuntimeFile(
  realSrc: string,
  srcInfo: { readonly size: number; readonly dev: number; readonly ino: number },
  destPath: string,
  expectedMode?: number,
): Promise<boolean> {
  if (!existsSync(destPath)) return false;
  const dstInfo = await lstat(destPath);
  if (!dstInfo.isFile() || dstInfo.isSymbolicLink()) return false;
  if (expectedMode !== undefined && (dstInfo.mode & 0o777) !== expectedMode) return false;
  if (dstInfo.dev === srcInfo.dev && dstInfo.ino === srcInfo.ino) return true;
  if (dstInfo.size !== srcInfo.size) return false;
  return (await readFile(destPath)).equals(await readFile(realSrc));
}

async function linkOrCopyToTempFile(params: {
  readonly realSrc: string;
  readonly tmpPath: string;
  readonly forceCopy: boolean;
  readonly canHardlinkMode: boolean;
}): Promise<boolean> {
  if (params.forceCopy || !params.canHardlinkMode) {
    await copyFile(params.realSrc, params.tmpPath);
    return true;
  }
  try {
    await link(params.realSrc, params.tmpPath);
    return false;
  } catch (err: unknown) {
    if (!isErrnoInSet(err, HARDLINK_FALLBACK_CODES)) throw err;
    await copyFile(params.realSrc, params.tmpPath);
    return true;
  }
}

async function linkOrCopyFileAtomic(params: {
  readonly realSrc: string;
  readonly destPath: string;
  readonly forceCopy: boolean;
  readonly mode?: number;
}): Promise<boolean> {
  const srcInfo = await stat(params.realSrc);
  if (!srcInfo.isFile()) {
    throw new Error(`Bundled node source is not a regular file: ${params.realSrc}`);
  }
  if (!params.forceCopy) {
    const matches = await isAlreadyMatchingRuntimeFile(
      params.realSrc,
      srcInfo,
      params.destPath,
      params.mode,
    );
    if (matches) return false;
  }
  const dir = dirname(params.destPath);
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const rand = randomBytes(4).toString("hex");
  const tmpPath = join(dir, `.runtime.tmp.${String(process.pid)}.${rand}`);
  const targetMode = params.mode ?? 0o644;
  const canHardlinkMode = params.mode === undefined || (srcInfo.mode & 0o777) === params.mode;
  try {
    const copied = await linkOrCopyToTempFile({
      realSrc: params.realSrc,
      tmpPath,
      forceCopy: params.forceCopy,
      canHardlinkMode,
    });
    if (copied) {
      await chmod(tmpPath, targetMode);
      await fsyncFilePath(tmpPath);
    }
    await rename(tmpPath, params.destPath);
    return true;
  } catch (err: unknown) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

async function syncCompanionLibnodeFiles(
  realSrcNode: string,
  runtimeDir: string,
  forceCopy: boolean,
): Promise<boolean> {
  const srcBinDir = dirname(realSrcNode);
  let changed = false;
  for (const candidateDir of [srcBinDir, join(srcBinDir, "..", "lib")]) {
    if (!existsSync(candidateDir)) continue;
    for (const name of await readdir(candidateDir)) {
      if (!LIBNODE_SHARED_RE.test(name)) continue;
      const realLib = await realpath(join(candidateDir, name));
      const libChanged = await linkOrCopyFileAtomic({
        realSrc: realLib,
        destPath: join(runtimeDir, name),
        forceCopy,
      });
      changed = libChanged || changed;
    }
  }
  return changed;
}

export async function installRuntimeNodeAtomic(params: {
  readonly realSrcNode: string;
  readonly runtimeNodePath: string;
  readonly forceCopy: boolean;
}): Promise<boolean> {
  const runtimeDir = dirname(params.runtimeNodePath);
  const nodeChanged = await linkOrCopyFileAtomic({
    realSrc: params.realSrcNode,
    destPath: params.runtimeNodePath,
    forceCopy: params.forceCopy,
    mode: 0o755,
  });
  const libsChanged = await syncCompanionLibnodeFiles(
    params.realSrcNode,
    runtimeDir,
    params.forceCopy,
  );
  if (nodeChanged || libsChanged) {
    await fsyncDirectoryPath(runtimeDir);
  }
  return nodeChanged || libsChanged;
}
