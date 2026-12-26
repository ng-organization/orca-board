import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

let fx: GitPushFixture;
let extraPathDir: string;
let markerFile: string;

function assertTempRemote(remotePath: string): void {
  const absTemp = resolve(fx.tempDir);
  const absRemote = resolve(remotePath);
  if (!absRemote.startsWith(`${absTemp}/`)) {
    throw new Error(`远端地址不在临时目录下：${absRemote}`);
  }
}

async function runShim(
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  return spawnCommand({
    bin: fx.shimGit,
    args,
    cwd: options?.cwd ?? fx.localRepo,
    env: {
      ...(options?.env ?? fx.baseEnv),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
}

async function prepareTwoBranchRepo(): Promise<{
  readonly otherBranch: string;
  readonly otherSha: string;
  readonly mainSha: string;
}> {
  const mainSha = await fx.gitLocal(["rev-parse", "HEAD"]);
  await fx.gitLocal(["checkout", "-q", "-b", "topic-a"]);
  const otherSha = await fx.commitFile("topic-a.txt", "topic a\n", "topic a");
  await fx.gitLocal(["checkout", "-q", "main"]);
  return { otherBranch: "topic-a", otherSha, mainSha };
}

async function prepareBlockedStrategyEnv(): Promise<Record<string, string | undefined>> {
  await fx.gitLocal(["config", "--local", "alias.merge-zzstrat", `!echo ALIAS > "${markerFile}"`]);
  await writeExecutableScript(
    join(extraPathDir, "git-merge-zzprog"),
    `#!/bin/sh\necho PROG > "${markerFile}"\nexit 0\n`,
  );
  return {
    ...fx.baseEnv,
    PATH: [fx.shimDir, extraPathDir, fx.toolBinDir].join(delimiter),
  };
}

async function blockedStrategyProblems(
  cases: ReadonlyArray<readonly string[]>,
  testEnv: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const args of cases) {
    const label = `git ${args.join(" ")}`;
    await rm(markerFile, { force: true });
    const res = await runShim(args, { env: testEnv });
    if (res.code === 0) {
      problems.push(`${label} 退出码为 0`);
    }
    if (res.stderr.trim().length === 0) {
      problems.push(`${label} 需说明原因`);
    }
    if (!/策略|strategy/iu.test(res.stderr)) {
      problems.push(`${label} 报错需提到策略：${res.stderr}`);
    }
    if (existsSync(markerFile)) {
      problems.push(`${label} 不得跑起假策略`);
    }
  }
  return problems;
}

beforeEach(async () => {
  fx = await createGitPushFixture();
  assertTempRemote(fx.remoteRepo);
  extraPathDir = join(fx.tempDir, "extra-path");
  markerFile = join(fx.tempDir, "marker.txt");
  await mkdir(extraPathDir, { recursive: true });
});

afterEach(async () => {
  await fx.cleanup();
});

it("bisect：view 与 visualize 均拦下", async () => {
  await fx.gitLocal(["config", "--local", "alias.zzbisect", `!echo BISECT > "${markerFile}"`]);

  for (const args of [
    ["bisect", "view"],
    ["bisect", "view", "zzbisect"],
    ["bisect", "visualize"],
    ["bisect", "visualize", "zzbisect"],
  ] as const) {
    await rm(markerFile, { force: true });
    const res = await runShim(args);
    expect.soft(res.code, `git ${args.join(" ")}`).not.toBe(0);
    expect.soft(res.stderr.trim().length, `git ${args.join(" ")} 需说明原因`).toBeGreaterThan(0);
    expect.soft(res.stderr, `git ${args.join(" ")} 报错需提到 bisect/view/visualize`).toMatch(
      /bisect|view|visualize|二分/iu,
    );
    expect.soft(existsSync(markerFile), `git ${args.join(" ")} 不得跑起别名`).toBe(false);
  }
});

it("bisect：常规二分流程能找到引入提交", async () => {
  const goodSha = await fx.commitFile("step.txt", "ok-1\n", "ok 1");
  await fx.commitFile("step.txt", "ok-2\n", "ok 2");
  const badSha = await fx.commitFile("step.txt", "BAD-3\n", "bad 3");
  await fx.commitFile("step.txt", "BAD-4\n", "bad 4");
  const tipSha = await fx.commitFile("step.txt", "BAD-5\n", "bad 5");

  expect((await runShim(["bisect", "start"])).code).toBe(0);
  expect((await runShim(["bisect", "bad", tipSha])).code).toBe(0);
  expect((await runShim(["bisect", "good", goodSha])).code).toBe(0);

  let foundSha = "";
  for (let i = 0; i < 6; i += 1) {
    const content = await readFile(join(fx.localRepo, "step.txt"), "utf8");
    const verdict = content.startsWith("BAD") ? "bad" : "good";
    const step = await runShim(["bisect", verdict]);
    expect(step.code).toBe(0);
    // git 2.55 起 bad 外面多了单引号，两种都认。
    const match = step.stdout.match(/^([0-9a-f]{40}) is the first (?:bad|'bad') commit$/mu);
    if (match !== null) {
      foundSha = match[1] ?? "";
      break;
    }
  }

  expect(foundSha).toBe(badSha);
});

it("bisect：log 与 reset 照常能用", async () => {
  const goodSha = await fx.commitFile("step.txt", "ok-1\n", "ok 1");
  const tipSha = await fx.commitFile("step.txt", "BAD-2\n", "bad 2");

  expect((await runShim(["bisect", "start"])).code).toBe(0);
  expect((await runShim(["bisect", "bad", tipSha])).code).toBe(0);
  expect((await runShim(["bisect", "good", goodSha])).code).toBe(0);

  const logRes = await runShim(["bisect", "log"]);
  expect(logRes.code).toBe(0);
  expect(logRes.stdout).toContain("git bisect start");
  expect((await runShim(["bisect", "reset"])).code).toBe(0);
});

it("合并策略名：非自带策略名在 merge（1/2：zzstrat 基本写法）下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  const { otherBranch } = await prepareTwoBranchRepo();
  expect(await blockedStrategyProblems([
    ["merge", "--strategy", "zzstrat", otherBranch],
    ["merge", "--strategy=zzstrat", otherBranch],
    ["merge", "--strat=zzstrat", otherBranch],
    ["merge", "-s", "zzstrat", otherBranch],
    ["merge", "-szzstrat", otherBranch],
  ], testEnv)).toEqual([]);
});

it("合并策略名：非自带策略名在 merge（2/2：组合短参数与 zzprog）下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  const { otherBranch } = await prepareTwoBranchRepo();
  expect(await blockedStrategyProblems([
    ["merge", "-qs", "zzstrat", otherBranch],
    ["merge", "-qszzstrat", otherBranch],
    ["merge", "--strategy", "zzprog", otherBranch],
    ["merge", "-szzprog", otherBranch],
  ], testEnv)).toEqual([]);
});

it("合并策略名：非自带策略名在 pull 各写法下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  expect(await blockedStrategyProblems([
    ["pull", "--strategy", "zzstrat", "origin", "main"],
    ["pull", "--strategy=zzprog", "origin", "main"],
    ["pull", "--strat=zzstrat", "origin", "main"],
    ["pull", "-s", "zzstrat", "origin", "main"],
    ["pull", "-szzprog", "origin", "main"],
    ["pull", "-qs", "zzstrat", "origin", "main"],
    ["pull", "-qszzprog", "origin", "main"],
  ], testEnv)).toEqual([]);
});

it("合并策略名：非自带策略名在 rebase 各写法下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  const { otherBranch } = await prepareTwoBranchRepo();
  expect(await blockedStrategyProblems([
    ["rebase", "--strategy", "zzstrat", otherBranch],
    ["rebase", "--strategy=zzprog", otherBranch],
    ["rebase", "--strat=zzstrat", otherBranch],
    ["rebase", "-s", "zzstrat", otherBranch],
    ["rebase", "-szzprog", otherBranch],
    ["rebase", "-qs", "zzstrat", otherBranch],
    ["rebase", "-qszzprog", "origin/main"],
  ], testEnv)).toEqual([]);
});

it("合并策略名：非自带策略名在 cherry-pick 各写法下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  const { otherSha } = await prepareTwoBranchRepo();
  expect(await blockedStrategyProblems([
    ["cherry-pick", "--strategy", "zzstrat", otherSha],
    ["cherry-pick", "--strategy=zzprog", otherSha],
    ["cherry-pick", "--strat=zzstrat", otherSha],
  ], testEnv)).toEqual([]);
});

it("合并策略名：非自带策略名在 revert 各写法下均拦下", async () => {
  const testEnv = await prepareBlockedStrategyEnv();
  const { otherSha } = await prepareTwoBranchRepo();
  expect(await blockedStrategyProblems([
    ["revert", "--strategy", "zzstrat", otherSha],
    ["revert", "--strategy=zzprog", otherSha],
    ["revert", "--strat=zzstrat", otherSha],
  ], testEnv)).toEqual([]);
});

it("合并策略名：六个自带策略名照旧能用", async () => {
  const { otherBranch } = await prepareTwoBranchRepo();

  for (const strategy of ["ort", "recursive", "resolve", "octopus", "ours", "subtree"] as const) {
    await fx.gitLocal(["checkout", "-q", "-B", `tmp-merge-${strategy}`, "main"]);
    const mergeRes = await runShim(["merge", "--no-edit", "--strategy", strategy, otherBranch]);
    expect.soft(mergeRes.code, `merge --strategy ${strategy}：${mergeRes.stderr}`).toBe(0);
  }
});

it("合并策略名：cherry-pick 与 rebase 带自带策略、-X 参数与无策略平常用法照旧能用", async () => {
  const { otherBranch, otherSha } = await prepareTwoBranchRepo();

  await fx.gitLocal(["checkout", "-q", "-B", "tmp-cp", "main"]);
  expect((await runShim(["cherry-pick", "--strategy", "ort", otherSha])).code).toBe(0);

  await fx.gitLocal(["checkout", "-q", "-B", "tmp-rebase", "main"]);
  expect((await runShim(["rebase", "--strategy", "ort", otherBranch])).code).toBe(0);

  await fx.gitLocal(["checkout", "-q", "-B", "tmp-x", "main"]);
  expect((await runShim(["merge", "--no-edit", "-Xtheirs", otherBranch])).code).toBe(0);

  await fx.gitLocal(["checkout", "-q", "-B", "tmp-plain", "main"]);
  expect((await runShim(["merge", "--no-edit", otherBranch])).code).toBe(0);
});
