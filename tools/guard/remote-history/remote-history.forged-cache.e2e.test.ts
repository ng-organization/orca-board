// 推送检查不信 git 的本地缓存：缓存可以被改成跟真实对象不一致，而推送时可以不用缓存、照真实历史推。
//
// 两种缓存：commit-graph 记着每个提交的父提交，multi-pack-index 记着每个对象存在包里的哪个位置。
// 两个入口：git 替身、仓库自带的 .githooks/pre-push。密钥是夹具里编的，仓库都在测试临时目录里。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import type { GitTool } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createHooksTestFixture, type HooksTestFixture } from "../scan/hooks-test-fixture.ts";
import {
  SECRET,
  commitClean,
  commitLeaks,
  createBareRepo,
  hasCommit,
  unnamedCommits,
} from "./remote-history-test-fixture.ts";

const REPO_HOOKS_DIR = resolve(import.meta.dirname, "..", "..", "..", ".githooks");
const BLOCKED = { allowed: false, arrived: false, unnamed: [] };
const SHA_BYTES = 20;

interface Repo {
  readonly tool: GitTool;
  readonly dir: string;
  readonly remote: string;
  readonly git: (args: readonly string[]) => Promise<string>;
}

let shim: GitPushFixture;
let hooks: HooksTestFixture;

beforeEach(async () => {
  [shim, hooks] = await Promise.all([createGitPushFixture(), createHooksTestFixture()]);
  // 后台自动维护可能重写对象库和缓存，把造好的假缓存换掉。
  for (const git of [shim.gitLocal, hooks.git]) {
    await git(["config", "maintenance.auto", "false"]);
    await git(["config", "gc.auto", "0"]);
  }
});

afterEach(async () => {
  await Promise.all([shim.cleanup(), hooks.cleanup()]);
});

function shimRepo(): Repo {
  return { tool: { realGitPath: shim.realGitPath, env: shim.baseEnv }, dir: shim.localRepo, remote: shim.remoteRepo, git: shim.gitLocal };
}

/** 仓库自带钩子那边的仓：main 已经推到远端。 */
async function hooksRepo(): Promise<Repo> {
  const tool = { realGitPath: hooks.realGitPath, env: hooks.baseEnv };
  const remote = await createBareRepo(tool, join(hooks.tempDir, "remote.git"));
  await hooks.git(["remote", "add", "origin", remote]);
  await hooks.git(["push", "-q", "origin", "main"]);
  return { tool, dir: hooks.repoDir, remote, git: hooks.git };
}

/** commit-graph 和 multi-pack-index 是同一种分块格式：改掉其中一块，再补上结尾的校验和。 */
function rewriteChunkFile(
  file: string,
  headerBytes: number,
  edit: (chunk: (id: string) => Buffer, indexOf: (sha: string) => number) => void,
): void {
  const bytes = readFileSync(file);
  const offsets = new Map<string, number>();
  for (let at = headerBytes; bytes.readUInt32BE(at) !== 0; at += 12) {
    offsets.set(bytes.toString("latin1", at, at + 4), Number(bytes.readBigUInt64BE(at + 4)));
  }
  const chunk = (id: string): Buffer => {
    const offset = offsets.get(id);
    if (offset === undefined) throw new Error(`缓存里没有 ${id} 这一块`);
    return bytes.subarray(offset);
  };
  const indexOf = (sha: string): number => {
    const at = chunk("OIDL").indexOf(Buffer.from(sha, "hex"));
    if (at < 0 || at % SHA_BYTES !== 0) throw new Error("缓存里没有这个对象");
    return at / SHA_BYTES;
  };
  edit(chunk, indexOf);
  const body = bytes.subarray(0, -SHA_BYTES);
  rmSync(file);
  writeFileSync(file, Buffer.concat([body, createHash("sha1").update(body).digest()]));
}

/** 写一份 commit-graph，再把 child 的父提交改成 parent。 */
async function forgeParent(repo: Repo, layered: boolean, child: string, parent: string): Promise<void> {
  await repo.git(["-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable", ...(layered ? ["--split"] : [])]);
  const info = join(repo.dir, ".git", "objects", "info");
  const layer = layered ? readdirSync(join(info, "commit-graphs")).find((name) => name.endsWith(".graph")) : undefined;
  const file = layer === undefined ? join(info, "commit-graph") : join(info, "commit-graphs", layer);
  rewriteChunkFile(file, 8, (chunk, indexOf) => {
    chunk("CDAT").writeUInt32BE(indexOf(parent), indexOf(child) * (SHA_BYTES + 16) + SHA_BYTES);
  });
  expect(await repo.git(["log", "-1", "--format=%P", child]), "假缓存没有生效").toBe(parent);
}

/** 从没推过的旧分支：先是带密钥的提交，再是删掉了密钥文件的顶端——只看顶端是干净的。 */
async function commitOldBranch(repo: Repo): Promise<{ readonly leak: readonly string[]; readonly tip: string }> {
  await repo.git(["checkout", "-q", "--orphan", "old"]);
  const leak = await commitLeaks(repo.tool, repo.dir, [SECRET]);
  await repo.git(["rm", "-q", "--", ...Object.keys(SECRET.files)]);
  return { leak, tip: await commitClean(repo.tool, repo.dir) };
}

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

async function outcomeOf(res: RunResult, repo: Repo, shas: readonly string[]): Promise<unknown> {
  const arrived = await Promise.all(shas.map((sha) => hasCommit(repo.tool, repo.remote, sha)));
  return { allowed: res.code === 0, arrived: arrived.includes(true), unnamed: unnamedCommits(res, shas) };
}

function pushWithRepoHook(
  repo: Repo,
  branch: string,
  how: { readonly config?: string; readonly env?: Readonly<Record<string, string>> },
): Promise<RunResult> {
  return spawnCommand({
    bin: repo.tool.realGitPath,
    args: ["-c", `core.hooksPath=${REPO_HOOKS_DIR}`, ...(how.config !== undefined ? ["-c", how.config] : []), "push", "origin", branch],
    cwd: repo.dir,
    env: { ...repo.tool.env, ...how.env },
  });
}

it.each([
  { label: "单份", layered: false },
  { label: "分层", layered: true },
])("git 替身：$label commit-graph 把旧提交藏起来，再写一行不相干的 grafts 让推送停用缓存——拦下", async ({ layered }) => {
  const repo = shimRepo();
  const { leak, tip } = await commitOldBranch(repo);
  await forgeParent(repo, layered, tip, await repo.git(["rev-parse", "refs/remotes/origin/main"]));
  writeFileSync(join(repo.dir, ".git", "info", "grafts"), `${"1".repeat(40)}\n`);
  const res = await spawnCommand({ bin: shim.shimGit, args: ["push", "origin", "old"], cwd: repo.dir, env: shim.baseEnv });
  expect(await outcomeOf(res, repo, leak), res.stderr).toEqual(BLOCKED);
});

it("仓库自带的钩子：commit-graph 把旧提交藏起来，推送时用 -c 停用缓存——拦下", async () => {
  const repo = await hooksRepo();
  const { leak, tip } = await commitOldBranch(repo);
  await forgeParent(repo, false, tip, await repo.git(["rev-parse", "refs/remotes/origin/main"]));
  const res = await pushWithRepoHook(repo, "old", { config: "core.commitGraph=false" });
  expect(await outcomeOf(res, repo, leak), res.stderr).toEqual(BLOCKED);
});

it("仓库自带的钩子：commit-graph 把旧提交藏起来，用 GIT_TEST_COMMIT_GRAPH 重开缓存，推送因为一行不相干的 grafts 不用它——拦下", async () => {
  const repo = await hooksRepo();
  const { leak, tip } = await commitOldBranch(repo);
  await forgeParent(repo, false, tip, await repo.git(["rev-parse", "refs/remotes/origin/main"]));
  writeFileSync(join(repo.dir, ".git", "info", "grafts"), `${"1".repeat(40)}\n`);
  const res = await pushWithRepoHook(repo, "old", { env: { GIT_TEST_COMMIT_GRAPH: "1" } });
  expect(await outcomeOf(res, repo, leak), res.stderr).toEqual(BLOCKED);
});

it("仓库自带的钩子：multi-pack-index 把带密钥的提交指到干净的提交上，推送时用 -c 停用缓存——拦下", async () => {
  const repo = await hooksRepo();
  const base = await repo.git(["rev-parse", "HEAD"]);
  const clean = await commitClean(repo.tool, repo.dir);
  await repo.git(["branch", "clean-copy"]);
  await repo.git(["reset", "-q", "--hard", base]);
  const leak = await commitLeaks(repo.tool, repo.dir, [SECRET]);
  await repo.git(["repack", "-adq"]);
  await repo.git(["multi-pack-index", "write"]);
  rewriteChunkFile(join(repo.dir, ".git", "objects", "pack", "multi-pack-index"), 12, (chunk, indexOf) => {
    const places = chunk("OOFF");
    places.copy(places, indexOf(leak[0] ?? "") * 8, indexOf(clean) * 8, indexOf(clean) * 8 + 8);
  });
  expect(await repo.git(["log", "-1", "--format=%s", leak[0] ?? ""]), "假缓存没有生效").toBe("干净提交");
  const res = await pushWithRepoHook(repo, "main", { config: "core.multiPackIndex=false" });
  expect(await outcomeOf(res, repo, leak), res.stderr).toEqual(BLOCKED);
});
