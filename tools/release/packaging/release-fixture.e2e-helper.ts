import { chmod, cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  packageReleaseTargets,
  readRepoNodeVersion,
  type PackageReleaseResult,
} from "./bundle.ts";
import { resolveGitCommitSha } from "./git-ops.ts";
import { runReleaseKeygen } from "../signing/sign-ops.ts";

export interface BuildPackedReleaseFixtureOptions {
  readonly repoRoot: string;
  readonly passphrase: string;
  readonly tempDirs: string[];
  readonly version?: string;
  readonly releaseSeq?: number;
  readonly skipSmokeTest?: boolean;
}

export interface PackedReleaseFixture {
  readonly workDir: string;
  readonly privPath: string;
  readonly pubPath: string;
  readonly nodeShim: string;
  readonly headSha: string;
  readonly packedDir: string;
  readonly packed: PackageReleaseResult;
}

async function createExecutableNodeShim(workDir: string): Promise<string> {
  const nodeShimPath = join(workDir, "node-shim");
  await writeFile(
    nodeShimPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  await chmod(nodeShimPath, 0o755);
  return nodeShimPath;
}

export async function buildPackedReleaseFixture(
  options: BuildPackedReleaseFixtureOptions,
): Promise<PackedReleaseFixture> {
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-e2e-fixture-"));
  options.tempDirs.push(workDir);
  const version = options.version ?? "0.1.0";
  const releaseSeq = options.releaseSeq ?? 1;
  const tag = `v${version}`;
  const privPath = join(workDir, "owner-keys", "release-signing.key.pem");
  const pubPath = join(workDir, "release-signing.pub.pem");
  const packedDir = join(workDir, "dist-release");

  const [, nodeShim, headSha, nodeVersion] = await Promise.all([
    runReleaseKeygen({
      repoRoot: options.repoRoot,
      privateKeyPath: privPath,
      publicKeyPath: pubPath,
      env: {},
      promptPassphrase: () => Promise.resolve(options.passphrase),
    }),
    createExecutableNodeShim(workDir),
    resolveGitCommitSha(options.repoRoot, "HEAD"),
    readRepoNodeVersion(options.repoRoot),
  ]);

  const packed = await packageReleaseTargets({
    repoRoot: options.repoRoot,
    version,
    releaseSeq,
    tag,
    commitSha: headSha,
    nodeVersion,
    outDir: packedDir,
    publicKeyPath: pubPath,
    localNodeBin: nodeShim,
    skipSmokeTest: options.skipSmokeTest ?? false,
  });

  return {
    workDir,
    privPath,
    pubPath,
    nodeShim,
    headSha,
    packedDir,
    packed,
  };
}

export async function clonePackedReleaseDir(
  fixture: PackedReleaseFixture,
  destDir: string,
): Promise<string> {
  await cp(fixture.packedDir, destDir, { recursive: true });
  return destDir;
}
