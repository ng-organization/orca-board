import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  ReleaseVersionSchema,
  type ReleaseTarget,
} from "@orca-board/contract";
import { computeFileSha256AndSize } from "@orca-board/host-runtime";

const execFileAsync = promisify(execFile);

const NODE_PUBRING_REPO_COMMIT =
  "481637f813e912c4aa3622d7964ab426c97b8e8d";
const NODE_PUBRING_SHA256 =
  "610b8d249da3d5733f5a128def2dd0294dbbf5b5713e6ca2529db8db419dee00";
const NODE_PUBRING_DOWNLOAD_URL = `https://raw.githubusercontent.com/nodejs/release-keys/${NODE_PUBRING_REPO_COMMIT}/gpg/pubring.kbx`;
const NODE_DIST_BASE_URL = "https://nodejs.org/dist";

const SHASUM_LINE_RE = /^([0-9a-f]{64})\s{2}(.+)$/u;

export interface ResolvedNodeBinary {
  readonly target: ReleaseTarget;
  readonly nodeBinPath: string;
  readonly licensePath: string;
}

export function formatOfficialNodeArchiveName(
  nodeVersion: string,
  target: ReleaseTarget,
): string {
  const validVersion = ReleaseVersionSchema.parse(nodeVersion);
  return `node-v${validVersion}-${target}.tar.xz`;
}

export function parseNodeShasumsText(
  content: string,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = SHASUM_LINE_RE.exec(line);
    if (match === null) continue;
    const sha = match[1];
    const filename = match[2];
    if (sha !== undefined && filename !== undefined) {
      map.set(filename, sha);
    }
  }
  return map;
}

/** 叫停时不指望对方理会 signal：等的这一头自己放手。 */
function settleUnlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error("下载已叫停。", { cause: reason }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

async function downloadFile(url: string, destPath: string, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  const response = await (signal === undefined
    ? fetch(url)
    : settleUnlessAborted(fetch(url, { signal }), signal));
  if (!response.ok || response.body === null) {
    throw new Error(
      `下载 ${url} 失败（HTTP ${String(response.status)} ${response.statusText}）。`,
    );
  }
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(destPath),
    );
  } catch (err: unknown) {
    // 半截文件不能留在缓存里：下回会被当成下好的拿去校验。
    await rm(destPath, { force: true });
    throw err;
  }
}

async function ensureVerifiedNodeKeyring(cacheDir: string, signal: AbortSignal | undefined): Promise<string> {
  const keyringPath = join(
    cacheDir,
    `nodejs-pubring-${NODE_PUBRING_REPO_COMMIT.slice(0, 12)}.kbx`,
  );
  let exists = false;
  try {
    exists = (await stat(keyringPath)).isFile();
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
  }
  if (!exists) {
    await downloadFile(NODE_PUBRING_DOWNLOAD_URL, keyringPath, signal);
  }
  const { sha256 } = await computeFileSha256AndSize(keyringPath);
  if (sha256 !== NODE_PUBRING_SHA256) {
    await rm(keyringPath, { force: true });
    throw new Error(
      `Node.js 官方公钥环 SHA-256 校验失败（expected=${NODE_PUBRING_SHA256} actual=${sha256}）。`,
    );
  }
  return keyringPath;
}

async function fetchAndVerifyNodeShasums(
  nodeVersion: string,
  keyringPath: string,
  workDir: string,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, string>> {
  const ascUrl = `${NODE_DIST_BASE_URL}/v${nodeVersion}/SHASUMS256.txt.asc`;
  const ascPath = join(workDir, `SHASUMS256-v${nodeVersion}.txt.asc`);
  const verifiedPath = join(workDir, `verified-shasums-v${nodeVersion}.txt`);
  await downloadFile(ascUrl, ascPath, signal);
  await execFileAsync("gpgv", [
    "--keyring",
    keyringPath,
    "--output",
    verifiedPath,
    ascPath,
  ]);
  const verifiedText = await readFile(verifiedPath, "utf8");
  return parseNodeShasumsText(verifiedText);
}

async function downloadAndExtractSingleNodeTarget(params: {
  readonly nodeVersion: string;
  readonly target: ReleaseTarget;
  readonly expectedSha256: string;
  readonly cacheDir: string;
  readonly signal: AbortSignal | undefined;
}): Promise<ResolvedNodeBinary> {
  const archiveName = formatOfficialNodeArchiveName(
    params.nodeVersion,
    params.target,
  );
  const archivePath = join(params.cacheDir, archiveName);
  let needDownload = true;
  try {
    if ((await stat(archivePath)).isFile()) {
      const existing = await computeFileSha256AndSize(archivePath);
      needDownload = existing.sha256 !== params.expectedSha256;
    }
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
  }
  if (needDownload) {
    await downloadFile(
      `${NODE_DIST_BASE_URL}/v${params.nodeVersion}/${archiveName}`,
      archivePath,
      params.signal,
    );
  }
  const actual = await computeFileSha256AndSize(archivePath);
  if (actual.sha256 !== params.expectedSha256) {
    await rm(archivePath, { force: true });
    throw new Error(
      `官方 Node 包 ${archiveName} SHA-256 校验失败（expected=${params.expectedSha256} actual=${actual.sha256}）。`,
    );
  }
  const extractDir = join(
    params.cacheDir,
    `extracted-v${params.nodeVersion}-${params.target}`,
  );
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });
  const topDir = `node-v${params.nodeVersion}-${params.target}`;
  await execFileAsync("tar", [
    "-xJf",
    archivePath,
    "-C",
    extractDir,
    `${topDir}/bin/node`,
    `${topDir}/LICENSE`,
  ]);
  const nodeBinPath = join(extractDir, topDir, "bin", "node");
  const licensePath = join(extractDir, topDir, "LICENSE");
  await chmod(nodeBinPath, 0o755);
  return { target: params.target, nodeBinPath, licensePath };
}

export async function resolveOfficialNodeBinaries(params: {
  readonly nodeVersion: string;
  readonly targets: readonly ReleaseTarget[];
  readonly cacheDir: string;
  readonly localNodeBin?: string;
  readonly localLicensePath?: string;
  /** 叫停下载。已经在跑的本机步骤（拷文件、验签、解包）做完才返回。 */
  readonly signal?: AbortSignal;
}): Promise<ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>> {
  const validVersion = ReleaseVersionSchema.parse(params.nodeVersion);
  await mkdir(params.cacheDir, { recursive: true });
  const result = new Map<ReleaseTarget, ResolvedNodeBinary>();

  if (params.localNodeBin !== undefined) {
    const localLicense = params.localLicensePath ?? params.localNodeBin;
    for (const target of params.targets) {
      const targetDir = join(params.cacheDir, `local-${target}`);
      await mkdir(targetDir, { recursive: true });
      const binDest = join(targetDir, "node");
      const licDest = join(targetDir, "LICENSE");
      await copyFile(params.localNodeBin, binDest);
      await chmod(binDest, 0o755);
      await copyFile(localLicense, licDest);
      result.set(target, {
        target,
        nodeBinPath: binDest,
        licensePath: licDest,
      });
    }
    return result;
  }

  const keyringPath = await ensureVerifiedNodeKeyring(params.cacheDir, params.signal);
  const shasums = await fetchAndVerifyNodeShasums(
    validVersion,
    keyringPath,
    params.cacheDir,
    params.signal,
  );
  for (const target of params.targets) {
    const archiveName = formatOfficialNodeArchiveName(validVersion, target);
    const expectedSha256 = shasums.get(archiveName);
    if (expectedSha256 === undefined) {
      throw new Error(
        `经 GPG 校验的 Node v${validVersion} SHASUMS256.txt 中未找到 ${archiveName}。`,
      );
    }
    const resolved = await downloadAndExtractSingleNodeTarget({
      nodeVersion: validVersion,
      target,
      expectedSha256,
      cacheDir: params.cacheDir,
      signal: params.signal,
    });
    result.set(target, resolved);
  }
  return result;
}
