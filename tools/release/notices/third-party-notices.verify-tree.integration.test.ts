import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
  type ReleaseArtifactEntry,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { packDirectoryToStrictTarGz } from "../packaging/tar-fs.ts";
import { parseEd25519SpkiPublicKey } from "../signing/crypto.ts";
import { runReleaseKeygen } from "../signing/sign-ops.ts";
import { verifyArtifactsMatchCleanCommitBuild } from "../signing/verify-tree.ts";
import { THIRD_PARTY_NOTICES_REPO_PATH } from "./third-party-notices.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  await writeFile(join(fakeRepo, ".node-version"), "26.13.1\n", "utf8");
  await writeFile(join(fakeRepo, "LICENSE"), "AGPL-3.0-only\n", "utf8");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: fakeRepo, env: gitEnv });
  await execFileAsync("git", ["add", "."], { cwd: fakeRepo, env: gitEnv });
  await execFileAsync("git", ["commit", "-m", "commit without notices"], {
    cwd: fakeRepo,
    env: gitEnv,
  });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: fakeRepo,
  });
  return { commitSha: stdout.trim(), pubPath };
}

async function createMinimalArchives(
  distDir: string,
): Promise<readonly ReleaseArtifactEntry[]> {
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
  const pinnedPublicKey = {
    ...parseEd25519SpkiPublicKey(pubPem),
    filePath: pubPath,
  };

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
