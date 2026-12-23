import { expect, it } from "vitest";
import type { TreeProcess } from "../adapters/process-cpu-probe.ts";
import { findWaitCommand } from "./watchdog-wait-commands.ts";

/** 根进程 1 是 AI，下面挂一条命令 2；`below` 再挂在 2 下面。 */
function treeOf(argv: readonly string[], below: readonly (readonly string[])[] = []): TreeProcess[] {
  return [
    { pid: 1, ppid: 0, argv: ["claude", "--model", "opus"] }, { pid: 2, ppid: 1, argv },
    ...below.map((child, idx) => ({ pid: 3 + idx, ppid: 2, argv: child })),
  ];
}

it.each([
  [["bash", "/opt/bin/orca-heavy", "pnpm", "run", "lint"], "orca-heavy"],
  [["/opt/bin/orca-heavy", "pnpm", "run", "lint"], "orca-heavy"],
  [["hc", "wait", "--children", "any"], "hc wait"],
  [["/usr/local/bin/hc", "wait", "t12", "--timeout", "600"], "hc wait"],
  [["gh", "run", "watch", "123", "--exit-status"], "gh run watch"],
  [["gh", "-R", "acme/widgets", "run", "watch", "123"], "gh run watch"],
  [["gh", "pr", "checks", "12", "--watch", "--interval", "30"], "gh pr checks --watch"],
  [["bash", "/opt/merge-when-green.sh", "12"], "merge-when-green"],
  [["/usr/bin/python3.13", "/opt/bin/merge-when-green.py", "1306"], "merge-when-green"],
  [["python3", "/opt/bin/merge-when-green.py", "1306", "240"], "merge-when-green"],
])("#1168 等待命令按命令名和参数认：%j 是在等 %s", (argv, name) => {
  expect(findWaitCommand(treeOf(argv))).toBe(name);
});

it.each([
  [["claude", "run orca-heavy first, then hc wait and gh run watch"]],
  [["bash", "-c", "echo hc wait; gh run watch 1"]],
  [["grep", "-rn", "orca-heavy", "docs"]],
  [["vim", "merge-when-green.sh"]],
  [["python3", "-c", "import os; print('merge-when-green.py')"]],
  [["python3.11", "-c", "merge-when-green.py"]],
  [["python3", "/opt/bin/report.py", "merge-when-green.py"]],
  [["python3-config", "merge-when-green.py"]],
  [["hc", "send", "t1", "wait"]],
  [["gh", "run", "list"]],
  [["gh", "pr", "checks", "12"]],
  [["gh", "pr", "comment", "12", "--body", "--watch"]],
  [["sleep", "3000"]],
  [["flock", "/tmp/x.lock", "true"]],
  [[]],
])("#1168 只提到这些字、参数对不上、光凭名字说明不了在等什么的，都不算：%j", (argv) => {
  expect(findWaitCommand(treeOf(argv))).toBeNull();
});

it("#1168 orca-heavy 只在排队时算在等；轮到以后底下挂着真命令，就按那条命令自己算", () => {
  const heavy = ["bash", "/opt/bin/orca-heavy", "pnpm", "test"];
  expect(findWaitCommand(treeOf(heavy, [["sleep", "2"]]))).toBe("orca-heavy");
  const running = (payload: readonly string[]) => [...treeOf(heavy, [["flock", "-n", "/tmp/a.lock", "sh"]]), { pid: 9, ppid: 3, argv: payload }];
  expect(findWaitCommand(running(["pnpm", "test"]))).toBeNull();
  expect(findWaitCommand(running(["hc", "wait", "t1"]))).toBe("hc wait");
});
