// 验收测试：#1139（#1103 子单 1）标准 5 前半——macOS 上建工作目录时，把工作目录的上一级目录（dirname(worktreePath)）
// 排除出时光机器备份：对它跑 `tmutil addexclusion <上一级目录>`；tmutil 失败（如没有完全磁盘访问权限）只记日志，不挡建目录。
// 纯内存：假 herdr-core 的 machine.exec 回一台 macOS 设备（uname -s = Darwin，sw_vers 回 macOS），测试期间 process.platform 也是 darwin，
// 实现用哪种方式认 macOS 都行。路径、设备名全是假的；只看经 machine.exec 发出的命令与 provisionWorkGroupWorktree 的返回。
import { basename, dirname } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { provisionWorkGroupWorktree } from "./work-group-worktree.ts";

const ORIGIN = "https://github.com/acme/widgets.git";
const REPO = "/srv/orca-data/repos/widgets";
const TREE = "/srv/orca-data/worktrees/wg-1139-a1b2c3/worker";
const PARENT = dirname(TREE);
const INPUT = {
  machine: "m1", repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/1139-worker",
  base: { kind: "new_branch", baseRef: "origin/main" },
} as const;

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true, enumerable: true, writable: false });
});
afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform);
});

function macDevice(tmutilExitCode: number): { readonly calls: RemoteExecParams[]; readonly deps: Parameters<typeof provisionWorkGroupWorktree>[0] } {
  const calls: RemoteExecParams[] = [];
  const answer = (argv: readonly string[]): HerdrExecResult => {
    const [bin = "", ...args] = argv;
    if (basename(bin) === "tmutil") {
      return fakeHcExecResult({ code: tmutilExitCode, stderr: tmutilExitCode === 0 ? "" : "tmutil: addexclusion requires Full Disk Access privileges.\n" });
    }
    if (bin === "git" && args.includes("get-url")) return fakeHcExecResult({ stdout: `${ORIGIN}\n` });
    if (bin === "uname") return fakeHcExecResult({ stdout: "Darwin\n" });
    if (bin === "sw_vers") return fakeHcExecResult({ stdout: "ProductName:\tmacOS\nProductVersion:\t26.1\n" });
    return fakeHcExecResult();
  };
  const deps = {
    client: {
      execOnMachine: (params: RemoteExecParams) => { calls.push(params); return Promise.resolve(answer(params.argv)); },
      waitTerminal: () => Promise.reject(new Error("no temporary clone terminal in #1139 tests")),
    },
    dispatch: {
      runTerminal: () => Promise.reject(new Error("no temporary clone terminal in #1139 tests")),
      removeTerminal: () => Promise.reject(new Error("no temporary clone terminal in #1139 tests")),
      killTerminal: () => Promise.reject(new Error("no temporary clone terminal in #1139 tests")),
    },
    logger: createNoopLogger(),
  };
  return { calls, deps };
}

const argvOf = (calls: readonly RemoteExecParams[]): readonly (readonly string[])[] => calls.map((c) => c.argv);
const excludesParent = (argv: readonly string[]): boolean =>
  argv.some((arg) => basename(arg) === "tmutil") && argv.includes("addexclusion") && argv.includes(PARENT);

it("标准5：macOS 上建工作目录时，对工作目录的上一级目录跑 tmutil addexclusion <上一级目录>，工作目录照常建好", async () => {
  const { calls, deps } = macDevice(0);
  const result = await provisionWorkGroupWorktree(deps, INPUT);
  expect(result, JSON.stringify(argvOf(calls))).toMatchObject({ ok: true, worktreePath: TREE });
  expect(argvOf(calls).some(excludesParent), `应有 tmutil addexclusion ${PARENT}；实际命令：${JSON.stringify(argvOf(calls))}`).toBe(true);
});

it("标准5：tmutil addexclusion 失败（退出 1）时不挡建工作目录：git worktree add 照跑、返回 ok", async () => {
  const { calls, deps } = macDevice(1);
  const result = await provisionWorkGroupWorktree(deps, INPUT);
  expect(argvOf(calls).some(excludesParent), `应先试过 tmutil addexclusion ${PARENT}；实际命令：${JSON.stringify(argvOf(calls))}`).toBe(true);
  expect(argvOf(calls).some((argv) => argv[0] === "git" && argv.includes("worktree") && argv.includes("add") && argv.includes(TREE))).toBe(true);
  expect(result).toMatchObject({ ok: true, worktreePath: TREE, branch: INPUT.branch });
});
