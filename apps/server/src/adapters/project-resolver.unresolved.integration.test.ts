import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY, type ProjectSummary } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "./logger.ts";
import { unresolvedReason } from "./project-resolver-unresolved-test-fixture.ts";
import { createProjectResolver, type ProjectResolverPort } from "./project-resolver.ts";

// Local folders asked through a real `git` child process. Only the retry timer is faked, so a retry starts when the
// test says so and nothing waits for wall-clock time. The languages installed on the machine must not matter, so the
// language tests put a small `git` on PATH that answers in Chinese unless it is told `LC_ALL=C`.

const RETRY_MS = 100;
const ORIGIN = "https://github.com/acme/widgets.git";

let root = "";
const live: ProjectResolverPort[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "orca-unresolved-")));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  while (live.length > 0) live.pop()?.dispose?.();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function makeRepo(dir: string): void {
  execFileSync("git", ["init", "-q", dir], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", ORIGIN], { stdio: "pipe" });
}

function setup(cwd: string) {
  const resolver = createProjectResolver({
    herdrClient: {
      start: () => Promise.resolve(),
      listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
      listMachines: () => Promise.resolve([]),
      execOnMachine: () => Promise.reject(new Error("a local folder must not be asked remotely")),
      isConnected: () => true,
      close: () => Promise.resolve(),
    },
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [RETRY_MS],
    random: () => 1,
    logger: createNoopLogger(),
  });
  live.push(resolver);
  return {
    resolve: () =>
      resolver.resolveProject({ machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, cwd, machineConnected: true }),
    reason: () => unresolvedReason(resolver, LOCAL_MACHINE_CODE, cwd),
    /** Lets the pending retry start, then waits for the listener to hear about the project it found. */
    retryUntilNotified: (): Promise<ProjectSummary> => {
      const notified = new Promise<ProjectSummary>((done) => {
        resolver.onProjectResolved?.((event) => { done(event.project); });
      });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(RETRY_MS);
      return notified;
    },
  };
}

interface BrokenFolder {
  readonly breakIt: (dir: string) => void;
  readonly fixIt: (dir: string) => void;
  readonly reason: string;
}

const BROKEN: ReadonlyArray<readonly [string, BrokenFolder]> = [
  ["文件夹没了", { breakIt: () => undefined, fixIt: makeRepo, reason: "local_git_cwd_missing" }],
  [".git 指向的地方没了", {
    breakIt: (dir) => {
      mkdirSync(dir);
      writeFileSync(join(dir, ".git"), `gitdir: ${join(dir, "..", "gone", ".git", "worktrees", "widgets")}\n`, "utf8");
    },
    fixIt: (dir) => {
      rmSync(join(dir, ".git"));
      makeRepo(dir);
    },
    reason: "local_git_exit_128",
  }],
  ["仓库配置坏了", {
    breakIt: (dir) => {
      makeRepo(dir);
      writeFileSync(join(dir, ".git", "config"), "[core\n", "utf8");
    },
    fixIt: (dir) => {
      rmSync(join(dir, ".git", "config"));
      makeRepo(dir);
    },
    reason: "local_git_exit_128",
  }],
];

it.each(BROKEN)("没查到｜本机%s：归「其他」，带原因，修好以后自己认回来并通知", async (...[, { breakIt, fixIt, reason }]) => {
  const dir = join(root, "widgets");
  breakIt(dir);
  const t = setup(dir);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.reason()).toBe(reason);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);

  fixIt(dir);
  expect(await t.retryUntilNotified()).toMatchObject({ kind: "remote_repo", name: "widgets" });
  expect(t.reason()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("没查到｜本机起不了 git：照旧归「正在识别项目…」，原因短词读得到", async () => {
  const emptyBin = join(root, "empty-bin");
  mkdirSync(emptyBin);
  vi.stubEnv("PATH", emptyBin);
  const t = setup(root);
  expect(await t.resolve()).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(vi.getTimerCount()).toBe(1);
  expect(t.reason()).toBe("local_git_error_ENOENT");
});

it("出错分类｜origin 解出来的路径 git 收不了（%00）：照旧归「正在识别项目…」并读得到原因，识别不整个失败", async () => {
  const dir = join(root, "widgets");
  execFileSync("git", ["init", "-q", dir], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "file:///tmp/a%00b"], { stdio: "pipe" });
  const t = setup(dir);
  await expect(t.resolve()).resolves.toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(t.reason()).toBe("local_git_error_ERR_INVALID_ARG_VALUE");
});

it("照旧｜本机真的不是仓库：归「其他」，不重试", async () => {
  const t = setup(root);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(vi.getTimerCount()).toBe(0);
});

it("原因｜本机真的不是仓库：没有「没查到」的原因", async () => {
  const t = setup(root);
  await t.resolve();
  expect(t.reason()).toBeNull();
});

/** Puts a `git` on PATH that always fails: in English when told `LC_ALL=C`, in Chinese otherwise. */
function installTranslatedGit(english: string, chinese: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = [
    "#!/bin/sh",
    'if [ "$ORCA_TEST_INHERITED" != "yes" ]; then echo "fatal: environment was not passed on" >&2; exit 3; fi',
    `if [ "$LC_ALL" = "C" ]; then echo "${english}" >&2; else echo "${chinese}" >&2; fi`,
    "exit 128",
  ];
  writeFileSync(join(bin, "git"), `${script.join("\n")}\n`, { encoding: "utf8", mode: 0o755 });
  vi.stubEnv("PATH", [bin, process.env["PATH"] ?? ""].join(delimiter));
  vi.stubEnv("ORCA_TEST_INHERITED", "yes");
  vi.stubEnv("LC_ALL", "zh_CN.UTF-8");
  vi.stubEnv("LANGUAGE", "zh_CN");
}

it("输出语言｜本机 git 平时说中文，「不是仓库」照样认得出，其余环境照旧传", async () => {
  installTranslatedGit(
    "fatal: not a git repository (or any of the parent directories): .git",
    "致命错误：不是 git 仓库（或者任何父目录）：.git",
  );
  const t = setup(root);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(vi.getTimerCount()).toBe(0);
  expect(t.reason()).toBeNull();
});

it("输出语言｜本机 git 平时说中文，「文件夹没了」照样认得出，其余环境照旧传", async () => {
  const gone = join(root, "gone");
  installTranslatedGit(
    `fatal: cannot change to '${gone}': No such file or directory`,
    `致命错误：不能改变到 '${gone}'：没有那个文件或目录`,
  );
  const t = setup(gone);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(vi.getTimerCount()).toBe(1);
  expect(t.reason()).toBe("local_git_cwd_missing");
});

it("没查到｜本机仓库属主不对：归「其他」，带原因，要重试", async () => {
  const message = `fatal: detected dubious ownership in repository at '${root}'`;
  installTranslatedGit(message, message);
  const t = setup(root);
  expect(await t.resolve()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(vi.getTimerCount()).toBe(1);
  expect(t.reason()).toBe("local_git_exit_128");
});
