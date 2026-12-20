import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
  type ReleaseTarget,
} from "@orca-board/contract";
import { computeFileSha256AndSize, type TarSnapshotEntry } from "@orca-board/host-runtime";
import { RELEASE_THIRD_PARTY_NOTICES_FILENAME } from "../notices/third-party-notices.ts";
import type { ResolvedNodeBinary } from "../packaging/node-dist.ts";
import { snapshotStrictTarGz } from "../packaging/tar-fs.ts";

const MAX_REPORTED_DIFFS = 10;
const SMALL_HASH_LIMIT = 256 * 1024;

export interface RootTextHashes {
  readonly licenseSha256: string;
  readonly thirdPartyNoticesSha256: string;
  readonly launcherSha256: string;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function hashFileFast(fullPath: string, size: number): Promise<string> {
  if (size <= SMALL_HASH_LIMIT) {
    return createHash("sha256").update(await readFile(fullPath)).digest("hex");
  }
  return (await computeFileSha256AndSize(fullPath)).sha256;
}

async function describeFsEntry(fullPath: string, rel: string): Promise<string> {
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) return `L:${await readlink(fullPath)}`;
  if (st.isDirectory()) return "D";
  if (st.isFile()) {
    const execBit = (st.mode & 0o111) !== 0 ? "x" : "-";
    return `F:${execBit}:${await hashFileFast(fullPath, st.size)}`;
  }
  throw new Error(`目录树包含非法文件类型：${rel}`);
}

function describeTarSnapshotEntry(entry: TarSnapshotEntry): string {
  if (entry.kind === "directory") return "D";
  if (entry.kind === "symlink") return `L:${entry.linkTarget}`;
  return `F:${entry.executable ? "x" : "-"}:${entry.sha256}`;
}

export async function snapshotDirectoryTree(
  rootDir: string,
): Promise<ReadonlyMap<string, string>> {
  const snapshot = new Map<string, string>();
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const entries = await readdir(current, { withFileTypes: true });
    const described = await Promise.all(
      entries.map(async (entry) => {
        const fullPath = join(current, entry.name);
        const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
        return { fullPath, rel, descriptor: await describeFsEntry(fullPath, rel) };
      }),
    );
    for (const item of described) {
      snapshot.set(item.rel, item.descriptor);
      if (item.descriptor === "D") stack.push(item.fullPath);
    }
  }
  return snapshot;
}

export function collectTreeDiffs(
  expected: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
): readonly string[] {
  const diffs: string[] = [];
  for (const [rel, expectedVal] of expected) {
    if (diffs.length >= MAX_REPORTED_DIFFS) return diffs;
    const actualVal = actual.get(rel);
    if (actualVal === undefined) diffs.push(`缺少条目 ${rel}`);
    else if (actualVal !== expectedVal) {
      diffs.push(`条目不一致 ${rel}（期望 ${expectedVal}，实际 ${actualVal}）`);
    }
  }
  for (const rel of actual.keys()) {
    if (diffs.length >= MAX_REPORTED_DIFFS) return diffs;
    if (!expected.has(rel)) diffs.push(`多出未知条目 ${rel}`);
  }
  return diffs;
}

export async function buildExpectedTargetSnapshot(params: {
  readonly appSnapshot: ReadonlyMap<string, string>;
  readonly manifest: ReleaseManifest;
  readonly target: ReleaseTarget;
  readonly buildId: string;
  readonly nodeBin: ResolvedNodeBinary;
  readonly rootTextHashes: RootTextHashes;
}): Promise<ReadonlyMap<string, string>> {
  const expected = new Map<string, string>([["app", "D"]]);
  for (const [rel, descriptor] of params.appSnapshot) expected.set(`app/${rel}`, descriptor);
  const [nodeHash, nodeLicenseHash] = await Promise.all([
    computeFileSha256AndSize(params.nodeBin.nodeBinPath),
    computeFileSha256AndSize(params.nodeBin.licensePath),
  ]);
  const validMeta = InstalledReleaseMetadataSchema.parse({
    schemaVersion: 1,
    version: params.manifest.version,
    releaseSeq: params.manifest.releaseSeq,
    tag: params.manifest.tag,
    commitSha: params.manifest.commitSha,
    target: params.target,
    nodeVersion: params.manifest.nodeVersion,
    builtAt: params.manifest.publishedAt,
    buildId: params.buildId,
  });
  expected.set("bin", "D");
  expected.set("bin/node", `F:x:${nodeHash.sha256}`);
  expected.set("bin/orca", `F:x:${params.rootTextHashes.launcherSha256}`);
  expected.set("LICENSE", `F:-:${params.rootTextHashes.licenseSha256}`);
  expected.set("NODE_LICENSE", `F:-:${nodeLicenseHash.sha256}`);
  expected.set(
    RELEASE_THIRD_PARTY_NOTICES_FILENAME,
    `F:-:${params.rootTextHashes.thirdPartyNoticesSha256}`,
  );
  expected.set(
    RELEASE_METADATA_FILENAME,
    `F:-:${sha256Text(`${JSON.stringify(validMeta, null, 2)}\n`)}`,
  );
  return expected;
}

export async function snapshotCandidateArchives(
  artifactsDir: string,
  artifacts: readonly ReleaseArtifactEntry[],
): Promise<ReadonlyMap<ReleaseTarget, ReadonlyMap<string, string>>> {
  const snapshots = new Map<ReleaseTarget, ReadonlyMap<string, string>>();
  await Promise.all(
    artifacts.map(async (artifact) => {
      const rawEntries = await snapshotStrictTarGz(join(artifactsDir, artifact.filename));
      const described = new Map<string, string>();
      for (const [rel, entry] of rawEntries) {
        described.set(rel, describeTarSnapshotEntry(entry));
      }
      snapshots.set(artifact.target, described);
    }),
  );
  return snapshots;
}
