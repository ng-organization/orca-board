import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  checkTextWithPublicMainCache,
  openPublicMainSessionForTree,
  resolveNonShimGitBinary,
  resolveRemoteMainTree,
  updateOwnerQuoteCache,
} from "../index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const GIT_ENV: Readonly<Record<string, string | undefined>> = {
  PATH: process.env["PATH"],
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function runGit(realGit: string, cwd: string, args: readonly string[]): string {
  return execFileSync(realGit, args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

function setupRepoFixture(realGit: string, q1: string): {
  readonly repoDir: string;
  readonly cacheDir: string;
  readonly claudeRoot: string;
} {
  const root = makeTempDir("pmc-int-");
  const repoDir = join(root, "repo");
  const cacheDir = join(root, "cache");
  const claudeRoot = join(root, "claude");
  const sessionFile = join(claudeRoot, "projects", "-tmp-r", "11111111-1111-4111-8111-111111111111.jsonl");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(sessionFile, ".."), { recursive: true });
  const q2 = "上线之前核对所有配置环境变量和数据库迁移脚本是否齐全";
  const qInlineCode = "本机提交前一道（`.githooks/pre-commit`），远端仓库每次推送再查一道（`.github/workflows/secrets.yml`），版本固定";
  writeFileSync(
    sessionFile,
    `${[
      JSON.stringify({ type: "user", sessionId: "s1", cwd: "/tmp/r", timestamp: new Date().toISOString(), message: { role: "user", content: q1 } }),
      JSON.stringify({ type: "user", sessionId: "s1", cwd: "/tmp/r", timestamp: new Date().toISOString(), message: { role: "user", content: q2 } }),
      JSON.stringify({ type: "user", sessionId: "s1", cwd: "/tmp/r", timestamp: new Date().toISOString(), message: { role: "user", content: qInlineCode } }),
    ].join("\n")}\n`,
  );
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  runGit(realGit, repoDir, ["init", "-q", "-b", "main"]);
  runGit(realGit, repoDir, ["remote", "add", "upstream", "https://example.invalid/org/repo.git"]);
  writeFileSync(join(repoDir, "doc1.md"), `${q1}\n\n${qInlineCode}\n`, "utf8");
  writeFileSync(join(repoDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  runGit(realGit, repoDir, ["add", "--", "doc1.md", "img.bin"]);
  runGit(realGit, repoDir, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "c1"]);
  const sha1 = runGit(realGit, repoDir, ["rev-parse", "HEAD"]).trim();
  runGit(realGit, repoDir, ["update-ref", "refs/remotes/upstream/main", sha1]);
  return { repoDir, cacheDir, claudeRoot };
}

it("reuses blobs across main advances, skips binary blobs, supports custom remotes, and resets corrupt DB", async () => {
  const realGit = resolveNonShimGitBinary("git", process.env);
  const q1 = "每次发布前先按模块把改动列清楚然后再写测试验证";
  const q2 = "上线之前核对所有配置环境变量和数据库迁移脚本是否齐全";
  const { repoDir, cacheDir, claudeRoot } = setupRepoFixture(realGit, q1);

  const r1 = await checkTextWithPublicMainCache({
    roots: [claudeRoot], cacheDir, text: q1,
    publicMain: { gitBin: realGit, repoDir, remoteName: "upstream", env: GIT_ENV },
  });
  expect(r1.matched).toBe(false);
  expect(statSync(join(cacheDir, "public-main.sqlite")).mode & 0o777).toBe(0o600);

  const qInlineCode = "本机提交前一道（`.githooks/pre-commit`），远端仓库每次推送再查一道（`.github/workflows/secrets.yml`），版本固定";
  const rInlineWithoutRepo = await checkTextWithPublicMainCache({ roots: [claudeRoot], cacheDir, text: qInlineCode });
  expect(rInlineWithoutRepo.matched).toBe(true);
  const rInlineWithRepo = await checkTextWithPublicMainCache({
    roots: [claudeRoot], cacheDir, text: qInlineCode,
    publicMain: { gitBin: realGit, repoDir, remoteName: "upstream", env: GIT_ENV },
  });
  expect(rInlineWithRepo.matched).toBe(false);

  writeFileSync(join(repoDir, "doc2.md"), `${q2}\n`, "utf8");
  runGit(realGit, repoDir, ["add", "--", "doc2.md"]);
  runGit(realGit, repoDir, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "c2"]);
  const sha2 = runGit(realGit, repoDir, ["rev-parse", "HEAD"]).trim();
  runGit(realGit, repoDir, ["update-ref", "refs/remotes/upstream/main", sha2]);

  const r2 = await checkTextWithPublicMainCache({
    roots: [claudeRoot], cacheDir, text: `${q1}\n${q2}`,
    publicMain: { gitBin: realGit, repoDir, remoteName: "upstream", env: GIT_ENV },
  });
  expect(r2.matched).toBe(false);

  const dbPath = join(cacheDir, "public-main.sqlite");
  expect(readFileSync(dbPath).byteLength).toBeGreaterThan(0);
  writeFileSync(dbPath, "not-a-sqlite-db", "utf8");
  const tree = await resolveRemoteMainTree({ gitBin: realGit, repoDir, remoteName: "upstream", env: GIT_ENV });
  if (tree.kind !== "found") throw new Error(`Expected found tree, got ${tree.kind}`);
  const s = await openPublicMainSessionForTree({ cacheDir, treeSha: tree.treeSha, gitBin: realGit, repoDir, env: GIT_ENV });
  s.close();
  const r3 = await checkTextWithPublicMainCache({
    roots: [claudeRoot], cacheDir, text: q2,
    publicMain: { gitBin: realGit, repoDir, remoteName: "upstream", env: GIT_ENV },
  });
  expect(r3.matched).toBe(false);
});
