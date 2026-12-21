import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
  type ReleaseArtifactEntry,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  packageReleaseTargets,
  type PackageReleaseOptions,
  type PackageReleaseResult,
} from "../packaging/bundle.ts";
import { INSTALL_SCRIPT_REPO_PATH } from "../packaging/install-script.ts";
import { packDirectoryToStrictTarGz, snapshotStrictTarGz } from "../packaging/tar-fs.ts";
import { parseEd25519SpkiPublicKey } from "../signing/crypto.ts";
import { runReleaseKeygen } from "../signing/sign-ops.ts";
import { verifyArtifactsMatchCleanCommitBuild } from "../signing/verify-tree.ts";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
} from "./third-party-notices.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const GIT_TEST_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createNodeShim(workDir: string): Promise<string> {
  const shimPath = join(workDir, "node-shim");
  await writeFile(shimPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  await chmod(shimPath, 0o755);
  return shimPath;
}

async function initCommitWithoutNotices(fakeRepo: string): Promise<{
  readonly commitSha: string;
  readonly pubPath: string;
}> {
  const keyDir = await makeTempDir("orca-notices-keys-");
  const privPath = join(keyDir, "release-signing.key.pem");
  const pubPath = join(fakeRepo, "apps/cli/src/release/release-signing.pub.pem");
  await runReleaseKeygen({
    repoRoot: fakeRepo,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    env: {},
    promptPassphrase: () => Promise.resolve("notices-verify-passphrase-2026"),
  });
  await writeFile(join(fakeRepo, ".node-version"), "26.13.1\n", "utf8");
  await writeFile(join(fakeRepo, "LICENSE"), "AGPL-3.0-only\n", "utf8");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: fakeRepo, env: GIT_TEST_ENV });
  await execFileAsync("git", ["add", "."], { cwd: fakeRepo, env: GIT_TEST_ENV });
  await execFileAsync("git", ["commit", "--no-gpg-sign", "-m", "commit without notices"], {
    cwd: fakeRepo,
    env: GIT_TEST_ENV,
  });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fakeRepo });
  return { commitSha: stdout.trim(), pubPath };
}

async function createMinimalArchives(distDir: string): Promise<readonly ReleaseArtifactEntry[]> {
  const tarSourceDir = await makeTempDir("orca-notices-tar-");
  await writeFile(join(tarSourceDir, "LICENSE"), "AGPL-3.0-only\n", "utf8");
  return Promise.all(
    RELEASE_TARGETS.map(async (target) => {
      const filename = formatReleaseArchiveFilename("0.1.0", target);
      const archivePath = join(distDir, filename);
      await packDirectoryToStrictTarGz(tarSourceDir, archivePath);
      const bytes = await readFile(archivePath);
      return {
        target,
        filename,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length,
        nodeVersion: "26.13.1",
      };
    }),
  );
}

it("refuses pre-signing tree verification when target commit omits docs/reference/third-party-notices.md", async () => {
  const fakeRepo = await makeTempDir("orca-notices-repo-");
  const distDir = await makeTempDir("orca-notices-dist-");
  const [{ commitSha, pubPath }, artifacts] = await Promise.all([
    initCommitWithoutNotices(fakeRepo),
    createMinimalArchives(distDir),
  ]);
  const pubPem = await readFile(pubPath, "utf8");
  const pinnedPublicKey = { ...parseEd25519SpkiPublicKey(pubPem), filePath: pubPath };

  await expect(
    verifyArtifactsMatchCleanCommitBuild({
      repoRoot: fakeRepo,
      artifactsDir: distDir,
      manifest: {
        schemaVersion: 1,
        version: "0.1.0",
        releaseSeq: 1,
        tag: "v0.1.0",
        commitSha,
        publishedAt: "2026-12-16T00:00:00.000Z",
        nodeVersion: "26.13.1",
        artifacts: [...artifacts],
      },
      pinnedPublicKey,
      hasExplicitPublicKeyOverride: false,
    }),
  ).rejects.toThrow(THIRD_PARTY_NOTICES_REPO_PATH);
});

async function packWithMinimalStage(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly outDir: string;
  readonly pubPath: string;
  readonly nodeShim: string;
  readonly stageApp?: PackageReleaseOptions["stageApp"];
}): Promise<PackageReleaseResult> {
  return packageReleaseTargets({
    repoRoot: params.repoRoot,
    version: "0.1.0",
    releaseSeq: 1,
    tag: "v0.1.0",
    commitSha: params.commitSha,
    nodeVersion: "26.13.1",
    outDir: params.outDir,
    publicKeyPath: params.pubPath,
    localNodeBin: params.nodeShim,
    skipSmokeTest: true,
    stageApp:
      params.stageApp ??
      (async ({ stagingAppDir }) => {
        const boardDistDir = join(stagingAppDir, "apps", "board", "dist");
        await mkdir(boardDistDir, { recursive: true });
        await writeFile(join(boardDistDir, "index.html"), "<!doctype html><title>stub</title>\n", "utf8");
      }),
  });
}

async function commitCleanLicenseAndNotices(
  fakeRepo: string,
  licenseText: string,
  noticesText: string,
): Promise<string> {
  const noticesPath = join(fakeRepo, THIRD_PARTY_NOTICES_REPO_PATH);
  const installScriptPath = join(fakeRepo, INSTALL_SCRIPT_REPO_PATH);
  await mkdir(dirname(noticesPath), { recursive: true });
  await mkdir(dirname(installScriptPath), { recursive: true });
  await writeFile(join(fakeRepo, "LICENSE"), licenseText, "utf8");
  await writeFile(noticesPath, noticesText, "utf8");
  await writeFile(installScriptPath, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
  await execFileAsync("git", ["add", "."], { cwd: fakeRepo, env: GIT_TEST_ENV });
  await execFileAsync("git", ["commit", "--no-gpg-sign", "-m", "commit clean license and notices"], {
    cwd: fakeRepo,
    env: GIT_TEST_ENV,
  });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fakeRepo });
  return stdout.trim();
}

it("packages LICENSE and THIRD_PARTY_NOTICES.md from target commitSha with non-executable permissions even when working tree is dirty", async () => {
  const fakeRepo = await makeTempDir("orca-bundle-commit-repo-");
  const distDir = await makeTempDir("orca-bundle-commit-dist-");
  const shimDir = await makeTempDir("orca-bundle-shim-");
  const [{ pubPath }, nodeShim] = await Promise.all([
    initCommitWithoutNotices(fakeRepo),
    createNodeShim(shimDir),
  ]);

  const committedLicense = "Committed AGPL-3.0-only license at target commit\n";
  const committedNotices = "# Third-Party Notices\n\nCommitted notices snapshot\n";
  const cleanSha = await commitCleanLicenseAndNotices(fakeRepo, committedLicense, committedNotices);

  const dirtyLicense = "DIRTY working-tree license content\n";
  await writeFile(join(fakeRepo, "LICENSE"), dirtyLicense, "utf8");
  await chmod(join(fakeRepo, "LICENSE"), 0o755);
  await writeFile(join(fakeRepo, THIRD_PARTY_NOTICES_REPO_PATH), "# Dirty\n", "utf8");
  await chmod(join(fakeRepo, THIRD_PARTY_NOTICES_REPO_PATH), 0o755);

  const packed = await packWithMinimalStage({
    repoRoot: fakeRepo,
    commitSha: cleanSha,
    outDir: join(distDir, "clean"),
    pubPath,
    nodeShim,
  });

  expect(packed.archivePaths).toHaveLength(RELEASE_TARGETS.length);
  const snapshots = await Promise.all(
    packed.archivePaths.map((archivePath) => snapshotStrictTarGz(archivePath)),
  );
  for (const snapshot of snapshots) {
    expect(snapshot.get("LICENSE")).toEqual({
      kind: "file",
      executable: false,
      size: Buffer.byteLength(committedLicense, "utf8"),
      sha256: sha256Utf8(committedLicense),
    });
    expect(snapshot.get(RELEASE_THIRD_PARTY_NOTICES_FILENAME)).toEqual({
      kind: "file",
      executable: false,
      size: Buffer.byteLength(committedNotices, "utf8"),
      sha256: sha256Utf8(committedNotices),
    });
    expect(snapshot.get("NODE_LICENSE")).toEqual({
      kind: "file",
      executable: false,
      size: Buffer.byteLength(dirtyLicense, "utf8"),
      sha256: sha256Utf8(dirtyLicense),
    });
  }
});

it("refuses packaging when target commitSha omits THIRD_PARTY_NOTICES or LICENSE", async () => {
  const fakeRepo = await makeTempDir("orca-bundle-missing-repo-");
  const distDir = await makeTempDir("orca-bundle-missing-dist-");
  const shimDir = await makeTempDir("orca-bundle-missing-shim-");
  const [{ commitSha: missingNoticesSha, pubPath }, nodeShim] = await Promise.all([
    initCommitWithoutNotices(fakeRepo),
    createNodeShim(shimDir),
  ]);

  await expect(
    packWithMinimalStage({
      repoRoot: fakeRepo,
      commitSha: missingNoticesSha,
      outDir: join(distDir, "missing-notices"),
      pubPath,
      nodeShim,
    }),
  ).rejects.toThrow(THIRD_PARTY_NOTICES_REPO_PATH);

  const noticesPath = join(fakeRepo, THIRD_PARTY_NOTICES_REPO_PATH);
  await mkdir(dirname(noticesPath), { recursive: true });
  await writeFile(noticesPath, "# Notices\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: fakeRepo, env: GIT_TEST_ENV });
  await execFileAsync("git", ["rm", "-f", "LICENSE"], { cwd: fakeRepo, env: GIT_TEST_ENV });
  await execFileAsync("git", ["commit", "--no-gpg-sign", "-m", "commit without LICENSE"], {
    cwd: fakeRepo,
    env: GIT_TEST_ENV,
  });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fakeRepo });
  await writeFile(join(fakeRepo, "LICENSE"), "working-tree-only\n", "utf8");

  await expect(
    packWithMinimalStage({
      repoRoot: fakeRepo,
      commitSha: stdout.trim(),
      outDir: join(distDir, "missing-license"),
      pubPath,
      nodeShim,
    }),
  ).rejects.toThrow("LICENSE");
});

it("waits for concurrent stageApp writes inside workDir to settle before cleanup when a sibling step fails", async () => {
  const fakeRepo = await makeTempDir("orca-bundle-settle-repo-");
  const distDir = await makeTempDir("orca-bundle-settle-dist-");
  const { pubPath } = await initCommitWithoutNotices(fakeRepo);
  const cleanSha = await commitCleanLicenseAndNotices(fakeRepo, "AGPL-3.0-only\n", "# Notices\n");
  const missingNodeBin = join(distDir, "nonexistent-node-binary");
  let stageSettledWithIntactWorkDir = false;

  await expect(
    packWithMinimalStage({
      repoRoot: fakeRepo,
      commitSha: cleanSha,
      outDir: join(distDir, "out"),
      pubPath,
      nodeShim: missingNodeBin,
      stageApp: async ({ stagingAppDir }) => {
        const nestedDir = join(stagingAppDir, "apps", "board", "dist");
        await mkdir(nestedDir, { recursive: true });
        for (let idx = 0; idx < 8; idx += 1) {
          await writeFile(join(nestedDir, `chunk-${String(idx)}.js`), "export {};\n", "utf8");
        }
        const checkContent = await readFile(join(nestedDir, "chunk-7.js"), "utf8");
        stageSettledWithIntactWorkDir = checkContent.includes("export");
      },
    }),
  ).rejects.toThrow(missingNodeBin);

  expect(stageSettledWithIntactWorkDir).toBe(true);
});
