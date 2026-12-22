// 验收测试：#1171 第 2 条（进程树收集层）。macOS / POSIX 上从终端根 PID 往下收集后代进程：`pgrep -P` 对 agy-swap 下的 agy 子进程
// 回退出码 1（空输出）或者直接报错时，要靠 `ps` 的父子表把多层后代（根 → 包装进程 → agy → agy 的子进程）全收齐，
// 且只收这棵树，不把别的进程算进来。命令执行换成假的（ps-table-1171-test-fixture.ts）。额度归属见 quota-agent-ps-subtree-1171.test.ts。
import { describe, expect, it } from "vitest";
import { listPosixSubtreeProcesses } from "./process-subtree.ts";
import { TREE, TREE_PIDS, fakeRunner, type PgrepMode } from "./ps-table-1171-test-fixture.ts";

const pidsOf = (nodes: readonly { readonly pid: number }[]): number[] => [...new Set(nodes.map((n) => n.pid))].sort((a, b) => a - b);

describe("#1171 第 2 条 pgrep 收不到子进程时回退 ps 父子表", () => {
  it.each<{ mode: PgrepMode; how: string }>([
    { mode: "exit1", how: "pgrep -P 退出码 1、空输出" },
    { mode: "exit3", how: "pgrep 退出码 3 报错" },
    { mode: "spawn_error", how: "pgrep 起不来（ENOENT）" },
  ])("#1171 第 2 条 $how：从终端根 PID 收齐四层后代（根 → 包装 → agy → 子进程），不收无关进程", async ({ mode }) => {
    const runner = fakeRunner(mode);
    const nodes = await listPosixSubtreeProcesses([TREE.root], { runCommand: runner.runCommand, nowMs: () => 0 });
    expect(pidsOf(nodes), `收集到的进程；调过的命令：\n${runner.calls.join("\n")}`).toEqual(TREE_PIDS);
    const parentOf = new Map(nodes.map((n) => [n.pid, n.ppid]));
    expect([parentOf.get(TREE.wrapper), parentOf.get(TREE.agy), parentOf.get(TREE.helper)], "父子关系照 ps 表").toEqual([TREE.root, TREE.wrapper, TREE.agy]);
  });

  it("#1171 第 2 条 种子同时给终端根与终端当前在跑的 agy 时也只收这一棵树", async () => {
    const runner = fakeRunner("exit1");
    const nodes = await listPosixSubtreeProcesses([TREE.root, TREE.agy], { runCommand: runner.runCommand, nowMs: () => 0 });
    expect(pidsOf(nodes), `调过的命令：\n${runner.calls.join("\n")}`).toEqual(TREE_PIDS);
  });
});
