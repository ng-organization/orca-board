import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../fixtures/guard-runner.ts";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

const SANDBOX_PREFIX = "orca-guard-workspace-test-";
const GUARD_PREFIX = "orca-guard-sample-";

type GuardWorkspace = typeof import("./guard-workspace.ts");
type RepoPair = Awaited<ReturnType<GuardWorkspace["createGuardRepoPair"]>>;

let toolRoot = "";
let realGitPath = "";
let env: Record<string, string | undefined> = {};

let sandbox = "";
let tempBase = "";
let workspace: GuardWorkspace;

beforeAll(async () => {
  toolRoot = await mkdtemp(join(tmpdir(), SANDBOX_PREFIX));
  const tools = await createIsolatedToolBin({
    dir: join(toolRoot, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境缺少真 git");
  }
  realGitPath = tools.realGitPath;
  const home = join(toolRoot, "home");
  await mkdir(home);
  env = {
    PATH: tools.binDir,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
});

afterAll(async () => {
  await removeReadOnlyTree(toolRoot, SANDBOX_PREFIX);
});

/**
 * 每条测试拿一份刚加载的模块和一个只属于自己的系统临时目录：
 * 「第一次建仓库」和「清理后不留东西」才不受别的测试先后影响。
 */
beforeEach(async () => {
  sandbox = await mkdtemp(join(toolRoot, SANDBOX_PREFIX));
  tempBase = join(sandbox, "tmp");
  await mkdir(tempBase);
  vi.stubEnv("TMPDIR", tempBase);
  vi.resetModules();
  workspace = await import("./guard-workspace.ts");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeReadOnlyTree(sandbox, SANDBOX_PREFIX);
});

function git(repoDir: string, args: readonly string[]): Promise<string> {
  return runRealGit(realGitPath, repoDir, args, env);
}

async function createPair(gitPath = realGitPath): Promise<RepoPair> {
  const dir = await workspace.createGuardTempDir(GUARD_PREFIX);
  return workspace.createGuardRepoPair({ dir, realGitPath: gitPath, env });
}

async function expectUntouchedPair(pair: RepoPair, baseSha: string): Promise<void> {
  expect(pair.baseSha).toBe(baseSha);
  expect(await git(pair.localRepo, ["rev-parse", "HEAD"])).toBe(baseSha);
  expect(await git(pair.localRepo, ["status", "--porcelain"])).toBe("");
  expect(await git(pair.remoteRepo, ["for-each-ref", "--format=%(objectname)"])).toBe(baseSha);
}

/** 真 git 外面包一层：照常执行，另把会新建仓库内容的子命令各记一行。 */
async function writeCountingGit(): Promise<{
  readonly gitPath: string;
  readonly readBuildCalls: () => Promise<readonly string[]>;
}> {
  const gitPath = join(sandbox, "counting-git");
  const logPath = join(sandbox, "counting-git.log");
  await writeFile(logPath, "", "utf8");
  await writeExecutableScript(
    gitPath,
    [
      "#!/usr/bin/env bash",
      'for arg in "$@"; do',
      '  case "$arg" in',
      `    init|clone|commit|push) printf '%s\\n' "$arg" >> "${logPath}"; break ;;`,
      "  esac",
      "done",
      `exec "${realGitPath}" "$@"`,
      "",
    ].join("\n"),
  );
  return {
    gitPath,
    readBuildCalls: async () =>
      (await readFile(logPath, "utf8")).split("\n").filter((line) => line.length > 0),
  };
}

describe("标准 1：createGuardTempDir 与 cleanupGuardTempDirs", () => {
  it("标准 1（建临时目录）：在系统临时目录下按前缀各建一个空目录，两次互不相同", async () => {
    const first = await workspace.createGuardTempDir(GUARD_PREFIX);
    const second = await workspace.createGuardTempDir(GUARD_PREFIX);

    expect(second).not.toBe(first);
    for (const dir of [first, second]) {
      expect(isAbsolute(dir)).toBe(true);
      expect(dirname(dir)).toBe(tempBase);
      expect(basename(dir).startsWith(GUARD_PREFIX)).toBe(true);
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it("标准 1（登记过的全部删掉）：不同前缀的都删，没登记的同前缀目录不动", async () => {
    const first = await workspace.createGuardTempDir(GUARD_PREFIX);
    const second = await workspace.createGuardTempDir("orca-guard-other-");
    await writeFile(join(first, "说明.txt"), "内容\n", "utf8");
    const unregistered = await mkdtemp(join(tempBase, GUARD_PREFIX));

    await workspace.cleanupGuardTempDirs();

    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(unregistered)).toBe(true);
  });

  it("标准 1（只读目录删得掉）：里外两层只读目录和只读文件一起删掉", async () => {
    const dir = await workspace.createGuardTempDir(GUARD_PREFIX);
    const outer = join(dir, "installed-shims");
    const inner = join(outer, "guard");
    await mkdir(inner, { recursive: true });
    await writeFile(join(inner, "git"), "#!/bin/sh\n", "utf8");
    await chmod(join(inner, "git"), 0o444);
    await chmod(inner, 0o555);
    await chmod(outer, 0o555);
    await chmod(dir, 0o555);

    await workspace.cleanupGuardTempDirs();

    expect(existsSync(dir)).toBe(false);
  });

  it("标准 1（重复清理不报错）：没建过、清过一次、目录已被别人删掉时都能再调用", async () => {
    await expect(workspace.cleanupGuardTempDirs()).resolves.toBeUndefined();

    const removedByOthers = await workspace.createGuardTempDir(GUARD_PREFIX);
    const kept = await workspace.createGuardTempDir(GUARD_PREFIX);
    await rm(removedByOthers, { recursive: true });

    await expect(workspace.cleanupGuardTempDirs()).resolves.toBeUndefined();
    expect(existsSync(kept)).toBe(false);
    await expect(workspace.cleanupGuardTempDirs()).resolves.toBeUndefined();
  });

  it("标准 1（清理后不留东西）：建过仓库再清理，系统临时目录是空的，之后还能接着建", async () => {
    await createPair();
    await createPair();

    await workspace.cleanupGuardTempDirs();
    expect(await readdir(tempBase)).toEqual([]);

    const again = await createPair();
    await expectUntouchedPair(again, again.baseSha);
    await workspace.cleanupGuardTempDirs();
    expect(await readdir(tempBase)).toEqual([]);
  });
});

describe("标准 1：createGuardRepoPair 给出的仓库", () => {
  it("标准 1（仓库内容）：裸仓和工作仓都在给定目录里，origin 指向自己的裸仓，首次提交已推上去", async () => {
    const dir = await workspace.createGuardTempDir(GUARD_PREFIX);
    const pair = await workspace.createGuardRepoPair({ dir, realGitPath, env });

    expect(pair.localRepo).not.toBe(pair.remoteRepo);
    for (const repo of [pair.localRepo, pair.remoteRepo]) {
      expect(relative(dir, repo)).toMatch(/^[^./]/u);
    }
    expect(await git(pair.remoteRepo, ["rev-parse", "--is-bare-repository"])).toBe("true");
    expect(await git(pair.localRepo, ["rev-parse", "--is-bare-repository"])).toBe("false");
    expect(await git(pair.localRepo, ["remote"])).toBe("origin");
    expect(await git(pair.localRepo, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(await git(pair.localRepo, ["diff-files", "--quiet"])).toBe("");
    expect(await readdir(tempBase)).toEqual([basename(dir)]);
    expect(await git(pair.localRepo, ["rev-parse", "@{upstream}"])).toBe(pair.baseSha);
    await expectUntouchedPair(pair, pair.baseSha);
  });

  it("标准 1（origin 各指各的）：第二份的取和推地址都是自己那份裸仓", async () => {
    const first = await createPair();
    const second = await createPair();

    expect(second.remoteRepo).not.toBe(first.remoteRepo);
    expect(second.localRepo).not.toBe(first.localRepo);
    for (const pair of [first, second]) {
      expect(await git(pair.localRepo, ["remote", "get-url", "--all", "origin"])).toBe(pair.remoteRepo);
      expect(await git(pair.localRepo, ["remote", "get-url", "--push", "--all", "origin"])).toBe(
        pair.remoteRepo,
      );
    }
  });
});

describe("标准 1：createGuardRepoPair 只建一次模板，之后都是复制", () => {
  it("标准 1（只建一次模板）：先后再建两份，都不再新建、提交或推送", async () => {
    const counting = await writeCountingGit();

    const first = await createPair(counting.gitPath);
    const buildCalls = await counting.readBuildCalls();
    expect(buildCalls).toContain("init");
    expect(buildCalls).toContain("commit");

    const second = await createPair(counting.gitPath);
    const third = await createPair(counting.gitPath);

    expect(await counting.readBuildCalls()).toEqual(buildCalls);
    await expectUntouchedPair(second, first.baseSha);
    await expectUntouchedPair(third, first.baseSha);
  });

  it("标准 1（只建一次模板）：同时要两份也只建一次", async () => {
    const counting = await writeCountingGit();

    const [first, second] = await Promise.all([
      createPair(counting.gitPath),
      createPair(counting.gitPath),
    ]);

    const commits = (await counting.readBuildCalls()).filter((call) => call === "commit");
    expect(commits).toHaveLength(1);
    await expectUntouchedPair(second, first.baseSha);
  });

  it("标准 1（两份互不影响）：在一份里提交和推送，另一份和之后新建的都看不到", async () => {
    const changed = await createPair();
    const other = await createPair();

    const newSha = await commitTestFile({
      realGitPath,
      repoDir: changed.localRepo,
      env,
      fileName: "notes.md",
      content: "只属于第一份的改动\n",
      message: "第一份的提交",
    });
    await git(changed.localRepo, ["push", "-q", "origin", "HEAD"]);
    expect(await git(changed.remoteRepo, ["for-each-ref", "--format=%(objectname)"])).toBe(newSha);

    const later = await createPair();
    for (const pair of [other, later]) {
      await expectUntouchedPair(pair, changed.baseSha);
      expect(existsSync(join(pair.localRepo, "notes.md"))).toBe(false);
      for (const repo of [pair.localRepo, pair.remoteRepo]) {
        await expect(git(repo, ["cat-file", "-e", newSha])).rejects.toThrow(newSha);
      }
    }
  });
});

describe("标准 1：writeRecordingGh 与 readGhCalls", () => {
  function runGh(path: string, args: readonly string[]): ReturnType<typeof spawnCommand> {
    return spawnCommand({ bin: path, args, cwd: sandbox, env });
  }

  it("标准 1（参数原样读回）：中英混排、全角标点、换行、空格、空字符串、引号都不走样，多次调用按先后排", async () => {
    const path = join(sandbox, "gh");
    const logPath = join(sandbox, "gh-calls.log");
    await workspace.writeRecordingGh({ path, logPath });
    const createArgs = [
      "issue",
      "create",
      "--title",
      "修复 Board 列表「已完成」不刷新：第 2 页（iPad）也一样！",
      "--body",
      "第一段 first line，含 'single' 和 \"double\" 引号\n\n  - 缩进的 `code` 与 $HOME、100%、C:\\new\\table\n",
      "--label",
      "",
      "--assignee= 前后有空格 ",
      "\n",
    ];
    const listArgs = ["pr", "list", "--search", "状态：open  两个空格\t制表符 *"];

    for (const args of [createArgs, listArgs, []]) {
      expect((await runGh(path, args)).code).toBe(0);
    }

    expect(await workspace.readGhCalls(logPath)).toEqual([createArgs, listArgs, []]);
  });

  it("标准 1（没被调用过）：读回空数组", async () => {
    const logPath = join(sandbox, "gh-calls.log");
    await workspace.writeRecordingGh({ path: join(sandbox, "gh"), logPath });

    expect(await workspace.readGhCalls(logPath)).toEqual([]);
  });

  it("标准 1（退出码和输出）：按给定的返回，调用照样记下", async () => {
    const path = join(sandbox, "gh");
    const logPath = join(sandbox, "gh-calls.log");
    const stdout = "已创建：it's \"done\" 100% $HOME\n第二行 `ok` \\n";
    await workspace.writeRecordingGh({ path, logPath, exitCode: 3, stdout });

    const result = await runGh(path, ["issue", "view", "7"]);

    expect(result.code).toBe(3);
    expect(result.stdout.trimEnd()).toBe(stdout);
    expect(await workspace.readGhCalls(logPath)).toEqual([["issue", "view", "7"]]);
  });

  it("标准 1（--version 照常回答）：即使设了失败退出码和别的输出，也报 gh 版本并成功退出", async () => {
    const path = join(sandbox, "gh");
    await workspace.writeRecordingGh({
      path,
      logPath: join(sandbox, "gh-calls.log"),
      exitCode: 1,
      stdout: "别的输出",
    });

    const result = await runGh(path, ["--version"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^gh version \d+\.\d+\.\d+/u);
    expect(result.stdout).not.toContain("别的输出");
  });
});
