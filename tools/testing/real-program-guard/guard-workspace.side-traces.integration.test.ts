import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createIsolatedToolBin, runRealGit, spawnCommand } from "../fixtures/guard-runner.ts";
import {
  cleanupGuardTempDirs,
  createGuardRepoPair,
  createGuardTempDir,
  readGhCalls,
  writeRecordingGh,
} from "./guard-workspace.ts";

let dir = "";
let realGitPath = "";
let env: Record<string, string | undefined> = {};

beforeEach(async () => {
  dir = await createGuardTempDir("orca-guard-side-traces-");
  const tools = await createIsolatedToolBin({
    dir: join(dir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境缺少真 git");
  }
  realGitPath = tools.realGitPath;
  env = {
    PATH: tools.binDir,
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
});

afterEach(cleanupGuardTempDirs);

// 新版 git 会在提交、推送之后留在后台做维护，它的锁文件可能被抄进模板，也可能抄到一半消失。
it("建模板时提交方和接收方都不起自动维护，复制出来的仓库里也不留这个设置", async () => {
  const tracePath = join(dir, "git-trace.log");
  const repoDir = join(dir, "repos");
  await mkdir(repoDir);

  const pair = await createGuardRepoPair({
    dir: repoDir,
    realGitPath,
    env: { ...env, GIT_TRACE: tracePath },
  });

  const trace = await readFile(tracePath, "utf8");
  expect(trace).toMatch(/receive-pack/u);
  expect(trace).not.toMatch(/git (?:maintenance|gc) /u);
  for (const repo of [pair.localRepo, pair.remoteRepo]) {
    const config = await runRealGit(realGitPath, repo, ["config", "--list"], env);
    expect(config).not.toMatch(/^(?:maintenance|gc|receive)\./mu);
  }
});

it("假 gh 被问 --version 时照常回答，但不算一次调用", async () => {
  const path = join(dir, "gh");
  const logPath = join(dir, "gh-calls.log");
  await writeRecordingGh({ path, logPath });

  const result = await spawnCommand({ bin: path, args: ["--version"], cwd: dir, env });

  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/^gh version \d+\.\d+\.\d+/u);
  expect(await readGhCalls(logPath)).toEqual([]);
});
