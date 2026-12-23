// 推送检查看到的历史必须就是 git 真要推出去的历史；远端已有的照旧放行（git 替身入口）。
//
// git 查提交时默认认本地的替换引用（refs/replace）和老式的 .git/info/grafts，推送时推的却是真实对象。
// 旧内容、密钥都是夹具里编的，仓库都在测试临时目录里。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import type { GitTool } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import {
  PRIVATE_WORD,
  SECRET,
  commitClean,
  commitLeaks,
  createBareRepo,
  hasCommit,
  unnamedCommits,
} from "./remote-history-test-fixture.ts";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const BLOCKED = { allowed: false, arrived: false, unnamed: [] };

let fx: GitPushFixture;
let tool: GitTool;

beforeEach(async () => {
  fx = await createGitPushFixture();
  tool = { realGitPath: fx.realGitPath, env: fx.baseEnv };
});

afterEach(async () => {
  await fx.cleanup();
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

function push(args: readonly string[]): Promise<RunResult> {
  return spawnCommand({ bin: fx.shimGit, args: ["push", ...args], cwd: fx.localRepo, env: fx.baseEnv });
}

async function outcomeOf(res: RunResult, targetRepo: string, shas: readonly string[]): Promise<unknown> {
  const arrived = await Promise.all(shas.map((sha) => hasCommit(tool, targetRepo, sha)));
  return { allowed: res.code === 0, arrived: arrived.includes(true), unnamed: unnamedCommits(res, shas) };
}

/** 从没推过的旧分支，带着密钥和私人词；跟远端已有的 main 没有共同历史。 */
async function commitUnpublishedOldBranch(): Promise<readonly string[]> {
  await fx.gitLocal(["checkout", "-q", "--orphan", "old"]);
  return commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD]);
}

it("用 git replace --graft 把旧历史接到远端已有的提交后面，再推旧分支——照样拦下", async () => {
  const shas = await commitUnpublishedOldBranch();
  await fx.gitLocal(["replace", "--graft", "refs/remotes/origin/main", "old"]);
  const res = await push(["origin", "old"]);
  expect(await outcomeOf(res, fx.remoteRepo, shas), res.stderr).toEqual(BLOCKED);
});

it("把带密钥的提交用 git replace 换成干净的，再推——照样拦下", async () => {
  const base = await fx.gitLocal(["rev-parse", "HEAD"]);
  const clean = await commitClean(tool, fx.localRepo);
  await fx.gitLocal(["reset", "-q", "--hard", base]);
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET]);
  await fx.gitLocal(["replace", shas[0] ?? "", clean]);
  const res = await push(["origin", "main"]);
  expect(await outcomeOf(res, fx.remoteRepo, shas), res.stderr).toEqual(BLOCKED);
});

it("用 .git/info/grafts 把旧历史接到远端已有的提交后面，再推旧分支——检查自己就拦下，点名旧提交", async () => {
  const published = await fx.gitLocal(["rev-parse", "refs/remotes/origin/main"]);
  const shas = await commitUnpublishedOldBranch();
  await writeFile(join(fx.localRepo, ".git", "info", "grafts"), `${published} ${shas.at(-1) ?? ""}\n`, "utf8");
  const res = await push(["origin", "old"]);
  expect(await outcomeOf(res, fx.remoteRepo, shas), res.stderr).toEqual(BLOCKED);
});

it("推往名字末尾带空格的新仓，旧仓的名字只差那个空格——问的是新仓，旧历史拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD]);
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  const newRepo = await createBareRepo(tool, `${fx.remoteRepo} `);
  await fx.gitLocal(["remote", "set-url", "origin", newRepo]);
  const res = await push(["origin", "main"]);
  expect(await outcomeOf(res, newRepo, shas), res.stderr).toEqual(BLOCKED);
});

it.each([
  { label: "轻量标签", tagArgs: ["tag", "v1"] },
  { label: "附注标签", tagArgs: [...IDENTITY, "tag", "-a", "v1", "-m", "第一版"] },
])("旧历史里的密钥确实早在远端，推「$label」——放行", async ({ tagArgs }) => {
  await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD]);
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(tagArgs);
  const res = await push(["origin", "v1"]);
  expect(
    { allowed: res.code === 0, tag: await fx.remoteRef("refs/tags/v1") },
    res.stderr,
  ).toEqual({ allowed: true, tag: await fx.gitLocal(["rev-parse", "refs/tags/v1"]) });
});

it("推送网址跟远端名配的网址对不上——照旧查全部历史，并说明为什么，不打印网址", async () => {
  const newRepo = await createBareRepo(tool, join(fx.tempDir, "new.git"));
  await fx.gitLocal(["remote", "set-url", "--push", "origin", newRepo]);
  const res = await push(["origin", "main"]);
  const notice = res.stderr.split("\n").filter((line) => line.includes("[推送检查]"));
  expect({
    allowed: res.code === 0,
    notices: notice.length,
    explains: notice[0]?.includes("对不上") === true && notice[0].includes("全部历史"),
    printsUrl: notice.join("\n").includes(newRepo),
  }, res.stderr).toEqual({ allowed: true, notices: 1, explains: true, printsUrl: false });
});
