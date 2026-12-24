/**
 * Fixture for the "public main file paths are not owner quotes" tests. Everything is made up
 * and lives under one temporary directory: HOME, transcripts, caches, repositories and the
 * bare repositories standing in for the remote.
 *
 * `judge` goes through the same exported calls as the push guard and the gh guard do:
 * resolve the remote main tree, open the public main session, pass its `lookupPostings`
 * to the owner-quote session.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import {
  OwnerQuoteCacheError,
  checkTextWithPublicMainCache,
  openOwnerQuoteCacheSession,
  openPublicMainSessionForTree,
  resolveNonShimGitBinary,
  resolveRemoteMainTree,
  type PublicMainSession,
} from "../../index.ts";

export interface World {
  readonly root: string;
  readonly realGit: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly git: (cwd: string, args: readonly string[]) => string;
  readonly dispose: () => void;
}

export interface Repo {
  readonly repoDir: string;
  readonly remoteDir: string;
}

export interface Owner {
  readonly claudeRoot: string;
  readonly cacheDir: string;
}

export type Verdict = "passed" | "blocked" | "error";

export interface Verdicts {
  readonly push: Verdict;
  readonly gh: Verdict;
  readonly manual: Verdict;
}

export const ALL_PASSED: Verdicts = { push: "passed", gh: "passed", manual: "passed" };
/** File paths are released for a push only; `gh` and the manual pre-check treat them as before. */
export const PUSH_ONLY_PASSED: Verdicts = { push: "passed", gh: "blocked", manual: "blocked" };
export const ALL_BLOCKED: Verdicts = { push: "blocked", gh: "blocked", manual: "blocked" };

export function createWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "pmp-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CACHE_HOME", join(home, ".cache"));
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  const env = {
    PATH: process.env["PATH"],
    HOME: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const realGit = resolveNonShimGitBinary("git", process.env);
  return {
    root,
    realGit,
    env,
    git: (cwd, args) =>
      execFileSync(realGit, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    dispose: () => {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A working repository whose `origin` is a fresh local bare repository. */
export function createRepo(world: World, name: string): Repo {
  const repoDir = join(world.root, name, "work");
  const remoteDir = join(world.root, name, "origin.git");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  world.git(remoteDir, ["init", "-q", "--bare", "-b", "main"]);
  world.git(repoDir, ["init", "-q", "-b", "main"]);
  world.git(repoDir, ["remote", "add", "origin", remoteDir]);
  return { repoDir, remoteDir };
}

export function cloneRepo(world: World, repo: Repo, name: string, extraArgs: readonly string[] = []): string {
  const dir = join(world.root, name);
  world.git(world.root, ["clone", "-q", ...extraArgs, `file://${repo.remoteDir}`, dir]);
  return dir;
}

/** Writes each path with content that never mentions any path, then commits them. */
export function commitPaths(world: World, repoDir: string, paths: readonly string[]): string {
  for (const [index, path] of paths.entries()) {
    const full = join(repoDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${randomUUID()}\n${String(index)}\n`, "utf8");
  }
  world.git(repoDir, ["add", "--", ...paths]);
  world.git(repoDir, ["commit", "-q", "-m", "add files"]);
  return world.git(repoDir, ["rev-parse", "HEAD"]);
}

export function removePaths(world: World, repoDir: string, paths: readonly string[]): void {
  world.git(repoDir, ["rm", "-q", "--", ...paths]);
  world.git(repoDir, ["commit", "-q", "-m", "remove files"]);
}

export function pushBranch(world: World, repoDir: string, branch = "main", remote = "origin"): void {
  world.git(repoDir, ["push", "-q", remote, branch]);
}

/** A transcript in which the owner typed each of `messages`, with its own empty cache. */
export function ownerSaid(world: World, messages: readonly string[]): Owner {
  const base = mkdtempSync(join(world.root, "owner-"));
  const claudeRoot = join(base, "claude");
  const sessionId = randomUUID();
  const file = join(claudeRoot, "projects", "-tmp-r", `${sessionId}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const lines = messages.map((content) =>
    JSON.stringify({ type: "user", sessionId, cwd: "/tmp/r", timestamp: new Date().toISOString(), message: { role: "user", content } }),
  );
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return { claudeRoot, cacheDir: join(base, "cache") };
}

/** Whether the owner-quote check alone, with nothing released, hits `text`. */
export function hitsWithoutPublicMain(owner: Owner, text: string): boolean {
  const session = openOwnerQuoteCacheSession({ roots: [owner.claudeRoot], cacheDir: owner.cacheDir });
  try {
    return session.checkText(text).matched;
  } finally {
    session.close();
  }
}

/** A cache error is how the guards refuse to send, so it is reported, not thrown. */
async function asVerdict(run: () => Promise<boolean>): Promise<Verdict> {
  try {
    return (await run()) ? "blocked" : "passed";
  } catch (err: unknown) {
    if (err instanceof OwnerQuoteCacheError) return "error";
    throw err;
  }
}

interface JudgeInput {
  readonly world: World;
  readonly owner: Owner;
  readonly repoDir: string;
  readonly text: string;
}

async function matchedThroughSession(input: JudgeInput, pushUrl: string | undefined): Promise<boolean> {
  const { world, owner, repoDir, text } = input;
  const session = openOwnerQuoteCacheSession({ roots: [owner.claudeRoot], cacheDir: owner.cacheDir });
  let publicSession: PublicMainSession | undefined;
  try {
    const git = { gitBin: world.realGit, repoDir, env: world.env };
    const tree = await resolveRemoteMainTree({ ...git, remoteName: "origin", ...(pushUrl === undefined ? {} : { pushUrl }) });
    if (tree.kind === "error") throw new OwnerQuoteCacheError("cache_io_error");
    if (tree.kind === "found") {
      publicSession = await openPublicMainSessionForTree({ ...git, cacheDir: owner.cacheDir, treeSha: tree.treeSha });
    }
    return session.checkText(text, publicSession?.lookupPostings).matched;
  } finally {
    publicSession?.close();
    session.close();
  }
}

async function matchedThroughManualCheck(input: JudgeInput): Promise<boolean> {
  const { world, owner, repoDir, text } = input;
  const result = await checkTextWithPublicMainCache({
    roots: [owner.claudeRoot],
    cacheDir: owner.cacheDir,
    text,
    publicMain: { gitBin: world.realGit, repoDir, remoteName: "origin", env: world.env },
  });
  return result.matched;
}

/**
 * The same text judged the three ways it can leave: `git push` (the push URL is known),
 * `gh` (commit of PR and issue text; no push URL) and the manual pre-check.
 */
export async function judge(world: World, owner: Owner, repoDir: string, text: string): Promise<Verdicts> {
  const input = { world, owner, repoDir, text };
  const pushUrl = world.git(repoDir, ["config", "--get", "remote.origin.url"]);
  return {
    push: await asVerdict(() => matchedThroughSession(input, pushUrl)),
    gh: await asVerdict(() => matchedThroughSession(input, undefined)),
    manual: await asVerdict(() => matchedThroughManualCheck(input)),
  };
}
