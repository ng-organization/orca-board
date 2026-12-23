// 推送检查以远端为准：仓库自带的 .githooks/pre-push 入口。
//
// 换网址、推新分支用真 git 带着这个钩子真推；问不到远端时 git 走不到钩子，所以直接跑钩子。
// 这个入口只查密钥和私人词，不查原话。密钥、私人词都是夹具里编的。
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import {
  PRIVATE_WORD,
  SECRET,
  UNASKABLE_REMOTES,
  ZERO_SHA,
  commitClean,
  commitLeaks,
  createBareRepo,
  hasCommit,
  hookOutcome,
  plantInputBox,
  saysFullScan,
  unnamedCommits,
  type UnaskableRemote,
} from "../remote-history/remote-history-test-fixture.ts";
import type { GitTool } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createHooksTestFixture, type HooksTestFixture } from "./hooks-test-fixture.ts";

const REPO_HOOKS_DIR = resolve(import.meta.dirname, "..", "..", "..", ".githooks");

let fx: HooksTestFixture;
let tool: GitTool;
let oldRepo: string;
let unaskable: UnaskableRemote | undefined;

beforeEach(async () => {
  fx = await createHooksTestFixture();
  tool = { realGitPath: fx.realGitPath, env: fx.baseEnv };
  oldRepo = await createBareRepo(tool, join(fx.tempDir, "old.git"));
  await fx.git(["remote", "add", "origin", oldRepo]);
});

afterEach(async () => {
  await unaskable?.close();
  unaskable = undefined;
  await fx.cleanup();
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

function pushWithRepoHook(branch: string): Promise<RunResult> {
  return spawnCommand({
    bin: fx.realGitPath,
    args: ["-c", `core.hooksPath=${REPO_HOOKS_DIR}`, "push", "origin", branch],
    cwd: fx.repoDir,
    env: fx.baseEnv,
  });
}

/** 本地 main 先进原仓（不经钩子，跟踪引用也就有了），再把 origin 换成别的网址。 */
async function publishThenChangeUrl(url: string): Promise<void> {
  await fx.git(["push", "-q", "origin", "main"]);
  await fx.git(["remote", "set-url", "origin", url]);
}

it.each([SECRET, PRIVATE_WORD])("第 1、8 条：给 origin 换网址后推 main，旧历史里的「$label」被仓库自带的钩子拦下", async (kind) => {
  const newRepo = await createBareRepo(tool, join(fx.tempDir, "new.git"));
  const shas = await commitLeaks(tool, fx.repoDir, [kind]);
  await publishThenChangeUrl(newRepo);
  const res = await pushWithRepoHook("main");
  const arrived = await Promise.all(shas.map((sha) => hasCommit(tool, newRepo, sha)));
  expect({ allowed: res.code === 0, arrived, unnamed: unnamedCommits(res, shas) }, res.stderr).toEqual({
    allowed: false,
    arrived: [false],
    unnamed: [],
  });
});

async function runHookAgainst(remote: UnaskableRemote): Promise<RunResult> {
  await publishThenChangeUrl(remote.url);
  return fx.runPrePush({ url: remote.url, newSha: await fx.git(["rev-parse", "HEAD"]), oldSha: ZERO_SHA });
}

it.each(UNASKABLE_REMOTES)("第 5、8 条：远端$label，旧历史里有密钥、私人词——拦下，不弹输入框、不打印网址", async ({ open }) => {
  unaskable = await open();
  const inputBox = await plantInputBox(tool, fx.repoDir, fx.tempDir);
  const shas = await commitLeaks(tool, fx.repoDir, [SECRET, PRIVATE_WORD]);
  const res = await runHookAgainst(unaskable);
  expect({ ...hookOutcome(res, unaskable, inputBox), unnamed: unnamedCommits(res, shas) }, res.stderr).toEqual({
    allowed: false,
    printedUrlParts: [],
    inputBoxShown: false,
    unnamed: [],
  });
});

it.each(UNASKABLE_REMOTES)("第 5、8 条：远端$label，历史干净——放行，并说明问不到远端、查了全部历史", async ({ open }) => {
  unaskable = await open();
  const inputBox = await plantInputBox(tool, fx.repoDir, fx.tempDir);
  await commitClean(tool, fx.repoDir);
  const res = await runHookAgainst(unaskable);
  expect({ ...hookOutcome(res, unaskable, inputBox), saysFullScan: saysFullScan(res) }, res.stderr).toEqual({
    allowed: true,
    printedUrlParts: [],
    inputBoxShown: false,
    saysFullScan: true,
  });
});

it("第 6、8 条（现在就过）：旧历史里的密钥、私人词确实早在远端，带一个干净提交推新分支——仓库自带的钩子放行", async () => {
  await commitLeaks(tool, fx.repoDir, [SECRET, PRIVATE_WORD]);
  await fx.git(["push", "-q", "origin", "main"]);
  await fx.git(["checkout", "-q", "-b", "topic"]);
  const sha = await commitClean(tool, fx.repoDir);
  const res = await pushWithRepoHook("topic");
  expect({ allowed: res.code === 0, arrived: await hasCommit(tool, oldRepo, sha) }, res.stderr).toEqual({ allowed: true, arrived: true });
});
