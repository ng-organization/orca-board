import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { runOwnerQuoteCli } from "./owner-quote.ts";
import { openGhPublicMainSessionIfNeeded } from "./owner-quote-public-main.ts";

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

const CheckSchema = z.object({
  matched: z.boolean(),
  mode: z.enum(["prose", "unstripped"]).nullable(),
  scoreUnits: z.number().nonnegative(),
  ms: z.number().nonnegative(),
});

async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  stdinText = "",
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runOwnerQuoteCli({
    argv,
    env,
    readStdin: () => Promise.resolve(Buffer.from(stdinText, "utf8")),
    writeStdout: (s) => { stdout += s; },
    writeStderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

function setupCliFixture(realGit: string, quote: string): {
  readonly repoDir: string;
  readonly cacheDir: string;
  readonly claudeRoot: string;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
} {
  const root = makeTempDir("oq-pm-cli-");
  const repoDir = join(root, "repo");
  const cacheDir = join(root, "cache");
  const claudeRoot = join(root, "claude");
  const sessionFile = join(claudeRoot, "projects", "-tmp-r", "22222222-2222-4222-8222-222222222222.jsonl");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(sessionFile, ".."), { recursive: true });
  writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "user", sessionId: "s2", cwd: "/tmp/r", timestamp: new Date().toISOString(), message: { role: "user", content: quote } })}\n`,
  );
  const gitEnv: Readonly<Record<string, string | undefined>> = {
    PATH: process.env["PATH"], HOME: root, XDG_CACHE_HOME: cacheDir, ORCA_BOARD_REAL_GIT: realGit,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  };
  execFileSync(realGit, ["init", "-q", "-b", "main"], { cwd: repoDir, env: gitEnv });
  execFileSync(realGit, ["remote", "add", "mirror", "https://example.invalid/org/mirror.git"], { cwd: repoDir, env: gitEnv });
  writeFileSync(join(repoDir, "notes.md"), `${quote}\n`, "utf8");
  execFileSync(realGit, ["add", "--", "notes.md"], { cwd: repoDir, env: gitEnv });
  execFileSync(realGit, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "init"], { cwd: repoDir, env: gitEnv });
  const sha = execFileSync(realGit, ["rev-parse", "HEAD"], { cwd: repoDir, env: gitEnv, encoding: "utf8" }).trim();
  execFileSync(realGit, ["update-ref", "refs/remotes/mirror/main", sha], { cwd: repoDir, env: gitEnv });
  return { repoDir, cacheDir, claudeRoot, gitEnv };
}

it("supports --remote <name>, rejects --remote without --repo, and rejects --repo on update", async () => {
  const realGit = resolveNonShimGitBinary("git", process.env);
  const quote = "每次发布之前都要确认所有远端分支的变更记录已经核对清楚再发版";
  const { repoDir, cacheDir, claudeRoot, gitEnv } = setupCliFixture(realGit, quote);

  const rMirror = await runCli(
    ["check", "--roots", claudeRoot, "--cache-dir", cacheDir, "--repo", repoDir, "--remote", "mirror"],
    gitEnv,
    quote,
  );
  expect({ code: rMirror.code, matched: parseJson(rMirror.stdout.trim(), CheckSchema).matched, stderr: rMirror.stderr }).toEqual({
    code: 0, matched: false, stderr: "",
  });

  const rOrigin = await runCli(["check", "--roots", claudeRoot, "--cache-dir", cacheDir, "--repo", repoDir], gitEnv, quote);
  expect({ code: rOrigin.code, matched: parseJson(rOrigin.stdout.trim(), CheckSchema).matched }).toEqual({ code: 1, matched: true });

  const rMissingRepo = await runCli(["check", "--remote", "mirror"], gitEnv, quote);
  expect({ code: rMissingRepo.code, stderr: rMissingRepo.stderr.trim() }).toEqual({ code: 2, stderr: "owner-quote: missing_repo" });

  const rUpdateRepo = await runCli(["update", "--repo", repoDir], gitEnv);
  expect({ code: rUpdateRepo.code, stderr: rUpdateRepo.stderr.trim() }).toEqual({ code: 2, stderr: "owner-quote: unknown_option" });
});

it("openGhPublicMainSessionIfNeeded forwards ORCA_BOARD_BOUND_REPO and ORCA_BOARD_BOUND_REPO_ALIASES from env", async () => {
  const realGit = resolveNonShimGitBinary("git", process.env);
  const newRepo = "fake-new-org/fake-repo";
  const oldRepo = "fake-old-org/fake-repo";
  const quote = "每次发布之前都要确认所有远端分支的变更记录已经核对清楚再发版";
  const { repoDir, cacheDir, gitEnv } = setupCliFixture(realGit, quote);
  execFileSync(realGit, ["remote", "add", "origin", `https://github.com/${oldRepo}.git`], { cwd: repoDir, env: gitEnv });
  const sha = execFileSync(realGit, ["rev-parse", "HEAD"], { cwd: repoDir, env: gitEnv, encoding: "utf8" }).trim();
  execFileSync(realGit, ["update-ref", "refs/remotes/origin/main", sha], { cwd: repoDir, env: gitEnv });

  const matchedSession = await openGhPublicMainSessionIfNeeded({
    cacheDir,
    cwd: repoDir,
    targetRepo: newRepo,
    env: {
      ...gitEnv,
      ORCA_BOARD_BOUND_REPO: newRepo,
      ORCA_BOARD_BOUND_REPO_ALIASES: oldRepo,
    },
  });
  try {
    expect(matchedSession).toBeDefined();
  } finally {
    matchedSession?.close();
  }

  const noAliasSession = await openGhPublicMainSessionIfNeeded({
    cacheDir,
    cwd: repoDir,
    targetRepo: newRepo,
    env: {
      ...gitEnv,
      ORCA_BOARD_BOUND_REPO: newRepo,
    },
  });
  try {
    expect(noAliasSession).toBeUndefined();
  } finally {
    noAliasSession?.close();
  }

  const outsideSession = await openGhPublicMainSessionIfNeeded({
    cacheDir,
    cwd: repoDir,
    targetRepo: "other-org/other-repo",
    env: {
      ...gitEnv,
      ORCA_BOARD_BOUND_REPO: newRepo,
      ORCA_BOARD_BOUND_REPO_ALIASES: oldRepo,
    },
  });
  try {
    expect(outsideSession).toBeUndefined();
  } finally {
    outsideSession?.close();
  }
});
