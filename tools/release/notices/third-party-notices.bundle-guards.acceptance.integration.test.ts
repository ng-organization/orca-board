import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { packageReleaseTargets } from "../packaging/bundle.ts";
import { THIRD_PARTY_NOTICES_REPO_PATH } from "./third-party-notices.ts";

const runCommand = promisify(execFile);
const createdDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupCommitMissingNotices(): Promise<{
  readonly repoDir: string;
  readonly outDir: string;
  readonly pubKeyPath: string;
  readonly fakeNodePath: string;
  readonly commitSha: string;
}> {
  const baseDir = await mkdtemp(join(tmpdir(), "orca-bundle-failfast-"));
  createdDirs.push(baseDir);
  const repoDir = join(baseDir, "repo");
  const outDir = join(baseDir, "out");
  const pubKeyPath = join(baseDir, "release.pub.pem");
  const fakeNodePath = join(baseDir, "fake-node");
  await mkdir(repoDir, { recursive: true });
  await Promise.all([
    writeFile(join(repoDir, "LICENSE"), "AGPL-3.0-only\n", "utf8"),
    writeFile(pubKeyPath, "placeholder-public-key\n", "utf8"),
    writeFile(fakeNodePath, "#!/bin/sh\nexit 0\n", "utf8"),
  ]);
  await chmod(fakeNodePath, 0o755);

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Verifier",
    GIT_AUTHOR_EMAIL: "verifier@example.invalid",
    GIT_COMMITTER_NAME: "Verifier",
    GIT_COMMITTER_EMAIL: "verifier@example.invalid",
  };
  await runCommand("git", ["init", "-b", "main"], { cwd: repoDir, env });
  await runCommand("git", ["add", "LICENSE"], { cwd: repoDir, env });
  await runCommand("git", ["commit", "--no-gpg-sign", "-m", "init without notices"], {
    cwd: repoDir,
    env,
  });
  const { stdout } = await runCommand("git", ["rev-parse", "HEAD"], { cwd: repoDir, env });
  return {
    repoDir,
    outDir,
    pubKeyPath,
    fakeNodePath,
    commitSha: stdout.trim(),
  };
}

it("fails fast on missing third-party notices before staging or creating workDir caches", async () => {
  const fixture = await setupCommitMissingNotices();
  let stageInvoked = false;

  await expect(
    packageReleaseTargets({
      repoRoot: fixture.repoDir,
      version: "0.1.0",
      releaseSeq: 1,
      tag: "v0.1.0",
      commitSha: fixture.commitSha,
      nodeVersion: "26.13.1",
      outDir: fixture.outDir,
      publicKeyPath: fixture.pubKeyPath,
      localNodeBin: fixture.fakeNodePath,
      skipSmokeTest: true,
      stageApp: async ({ stagingAppDir }) => {
        stageInvoked = true;
        await mkdir(stagingAppDir, { recursive: true });
      },
    }),
  ).rejects.toThrow(THIRD_PARTY_NOTICES_REPO_PATH);

  expect(stageInvoked).toBe(false);
});
