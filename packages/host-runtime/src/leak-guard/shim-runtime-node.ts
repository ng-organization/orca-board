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

async function isAlreadyMatchingRuntimeNode(
  realSrcNode: string,
  srcSize: number,
  srcDev: number,
  srcIno: number,
  runtimeNodePath: string,
): Promise<boolean> {
  if (!existsSync(runtimeNodePath)) return false;
  const dstInfo = await lstat(runtimeNodePath);
  if (!dstInfo.isFile() || dstInfo.isSymbolicLink() || (dstInfo.mode & 0o777) !== 0o755) {
    return false;
  }
  if (dstInfo.dev === srcDev && dstInfo.ino === srcIno) return true;
  if (dstInfo.size !== srcSize) return false;
  return (await readFile(runtimeNodePath)).equals(await readFile(realSrcNode));
}

async function linkOrCopyToTempFile(
  realSrcNode: string,
  tmpNodePath: string,
  forceCopy: boolean,
): Promise<boolean> {
  if (forceCopy) {
    await copyFile(realSrcNode, tmpNodePath);
    return true;
  }
  try {
    await link(realSrcNode, tmpNodePath);
    return false;
  } catch (err: unknown) {
    if (!isErrnoInSet(err, HARDLINK_FALLBACK_CODES)) throw err;
    await copyFile(realSrcNode, tmpNodePath);
    return true;
  }
}

export async function installRuntimeNodeAtomic(params: {
  readonly realSrcNode: string;
  readonly runtimeNodePath: string;
  readonly forceCopy: boolean;
}): Promise<boolean> {
  const srcInfo = await stat(params.realSrcNode);
  if (!srcInfo.isFile()) {
    throw new Error(`Bundled node source is not a regular file: ${params.realSrcNode}`);
  }
  if (!params.forceCopy) {
    const matches = await isAlreadyMatchingRuntimeNode(
      params.realSrcNode,
      srcInfo.size,
      srcInfo.dev,
      srcInfo.ino,
      params.runtimeNodePath,
    );
    if (matches) return false;
  }

  const runtimeDir = dirname(params.runtimeNodePath);
  await mkdir(runtimeDir, { recursive: true, mode: 0o755 });
  const rand = randomBytes(4).toString("hex");
  const tmpNodePath = join(runtimeDir, `.node.tmp.${String(process.pid)}.${rand}`);
  try {
    const copied = await linkOrCopyToTempFile(params.realSrcNode, tmpNodePath, params.forceCopy);
    await chmod(tmpNodePath, 0o755);
    if (copied) await fsyncFilePath(tmpNodePath);
    await rename(tmpNodePath, params.runtimeNodePath);
    await fsyncDirectoryPath(runtimeDir);
    return true;
  } catch (err: unknown) {
    await rm(tmpNodePath, { force: true });
    throw err;
  }
}
