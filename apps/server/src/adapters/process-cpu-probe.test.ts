import { expect, it } from "vitest";
import {
  createProcessTreeCpuProbe, parseLinuxProcStatCpu, parsePsArgvTable, parsePsCpuTable, type ProcessCpuNode,
} from "./process-cpu-probe.ts";

const node = (pid: number, ppid: number, cpuMs: number, startTimeTicks: number | null = pid, exitedChildrenCpuMs: number | null = 0): ProcessCpuNode =>
  ({ pid, ppid, cpuMs, startTimeTicks, exitedChildrenCpuMs, exited: false, comm: `p${String(pid)}` });
const root = (rootPid: number | null) => ({ rootPid, foregroundPid: null });

/** 依次吐出给定的整张进程表，两次之间正好过去 1 秒；记下读了几次表。 */
function probeOver(...tables: readonly (readonly ProcessCpuNode[] | Error)[]) {
  let reads = 0;
  let now = 0;
  const argvReads: number[][] = [];
  const probe = createProcessTreeCpuProbe({
    readTable: () => {
      const table = tables[reads] ?? [];
      reads += 1;
      return table instanceof Error ? Promise.reject(table) : Promise.resolve(table);
    },
    readArgv: (pids) => { argvReads.push([...pids]); return Promise.resolve(new Map(pids.map((pid) => [pid, [`cmd${String(pid)}`]]))); },
    wait: (ms) => { now += ms; return Promise.resolve(); },
    monotonicNowMs: () => now,
  });
  return { probe, reads: () => reads, argvReads };
}

it("#1168 早先忙过、现在空闲的进程树不算活跃；子进程正在用 CPU 的算", async () => {
  const { probe } = probeOver(
    [node(10, 1, 50), node(11, 10, 9_000_000), node(20, 1, 50), node(21, 20, 100)],
    [node(10, 1, 50), node(11, 10, 9_000_000), node(20, 1, 50), node(21, 20, 1_000)],
  );
  const [quiet, busy] = await probe.sample([root(10), root(20)]);
  expect(quiet).toMatchObject({ active: false, summary: "idle: 0% CPU over 1.0s across 2 process(es), top p10 0%" });
  expect(busy).toMatchObject({ active: true, summary: "active: 90% CPU over 1.0s across 2 process(es), top p21 90%" });
});

it("#1168 界面转圈那点 CPU（6%）不算活跃，整树合计到 10% 才算", async () => {
  const { probe } = probeOver(
    [node(10, 1, 0), node(20, 1, 0), node(21, 20, 0)],
    [node(10, 1, 60), node(20, 1, 50), node(21, 20, 50)],
  );
  expect((await probe.sample([root(10), root(20)])).map((r) => r.active)).toEqual([false, true]);
});

it("#1168 窗口里新起的进程、复用了旧 pid 的进程，按它自己用掉的全部算", async () => {
  const { probe } = probeOver(
    [node(10, 1, 0), node(12, 10, 5_000, 7), node(20, 1, 0), node(21, 20, 5_000, null)],
    [node(10, 1, 0), node(12, 10, 5_100, 900), node(20, 1, 0), node(21, 20, 300, null), node(22, 20, 200)],
  );
  const readings = await probe.sample([root(10), root(20)]);
  expect(readings[0]?.summary).toContain("510% CPU");
  expect(readings[1]?.summary).toContain("50% CPU");
});

it("#1168 不管问几个终端，整张表只读两次；一个进程号都没有时不读", async () => {
  const many = probeOver([node(10, 1, 0)], [node(10, 1, 0)]);
  expect(await many.probe.sample(Array.from({ length: 40 }, () => root(10)))).toHaveLength(40);
  expect(many.reads()).toBe(2);
  const none = probeOver();
  expect(await none.probe.sample([root(null), root(0)])).toEqual([
    { active: false, summary: "not measured: the terminal has no process id", processes: [] },
    { active: false, summary: "not measured: the terminal has no process id", processes: [] },
  ]);
  expect(none.reads()).toBe(0);
});

it("#1168 进程已退出、读表失败都不抛错，摘要写明原因", async () => {
  const gone = await probeOver([node(10, 1, 0)], []).probe.sample([root(10)]);
  expect(gone).toEqual([{ active: false, summary: "not measured: process 10 is not running", processes: [] }]);
  const failed = await probeOver([node(10, 1, 0)], new Error("ps timed out")).probe.sample([root(10), root(null)]);
  expect(failed.map((r) => r.active)).toEqual([false, false]);
  expect(failed[0]?.summary).toContain("ps timed out");
});

it("#1168 Linux：/proc/<pid>/stat 的用户态加内核态时间换成毫秒，进程名带括号空格也认", () => {
  const raw = "42 (a (b) c) S 7 42 42 0 -1 4194560 100 0 0 0 150 25 900 900 20 0 1 0 5555 1000 10";
  expect(parseLinuxProcStatCpu(raw)).toEqual({ pid: 42, ppid: 7, comm: "a (b) c", startTimeTicks: 5555, cpuMs: 1_750, exitedChildrenCpuMs: 18_000, exited: false });
  expect(parseLinuxProcStatCpu("garbage")).toBeNull();
});

it("#1168 macOS：ps 的几种 CPU 时间写法都认，僵尸进程和读不懂的行跳过", () => {
  const out = [
    "  10     1 Ss     0:01.25 /bin/zsh", "  11    10 R+   123:04.50 /Applications/My App/node", "  12    10 S  2-03:04:05 sleep",
    "  13    10 Z      0:00.00 (gone)", "  14    10 S      -       odd",
  ].join("\n");
  expect(parsePsCpuTable(out).map(({ pid, comm, cpuMs }) => ({ pid, comm, cpuMs }))).toEqual([
    { pid: 10, comm: "/bin/zsh", cpuMs: 1_250 },
    { pid: 11, comm: "/Applications/My App/node", cpuMs: 7_384_500 },
    { pid: 12, comm: "sleep", cpuMs: 183_845_000 },
  ]);
});

it("#1168 窗口里已退出的子进程用掉的 CPU 算进来：短命令首尾相接也算活跃，等父进程回收的老账不重复算", async () => {
  const { probe } = probeOver(
    [node(10, 1, 0, 10, 5_000), node(11, 10, 40), node(20, 1, 0, 20, 0), node(21, 20, 8_000), node(22, 21, 3_000, 22, 500), node(30, 1, 0, 30, 0), node(31, 30, 0, 31, 100)],
    [node(10, 1, 0, 10, 5_900), node(20, 1, 0, 20, 11_520), node(30, 1, 0, 30, 0), node(31, 30, 300, 31, 100)],
  );
  const readings = await probe.sample([root(10), root(20), root(30)]);
  expect(readings[0]?.summary, "900 毫秒里有 40 毫秒是窗口前用的").toContain("86% CPU");
  expect(readings[1], "子孙俩窗口前就用了 11.5 秒，窗口里只有 20 毫秒").toMatchObject({ active: false });
  expect(readings[1]?.summary).toContain("2% CPU");
  expect(readings[2]?.summary, "还活着的子进程只按它自己那份算一次").toContain("30% CPU");
});

it("#1168 已退出、还没被回收的子进程留着老账：回收时不会一下子冒出来，它自己不算在跑的进程", async () => {
  const zombie = { ...node(11, 10, 60_000), exited: true };
  const { probe } = probeOver([node(10, 1, 0), zombie], [node(10, 1, 0, 10, 60_000)]);
  expect((await probe.sample([root(10)]))[0]?.active).toBe(false);
  const onlyZombie = probeOver([{ ...node(10, 1, 0), exited: true }], [{ ...node(10, 1, 0), exited: true }]);
  expect((await onlyZombie.probe.sample([root(10)]))[0]?.summary).toContain("is not running");
});

it("#1168 系统不给已退出子进程的 CPU 时，摘要写明这部分没量到", async () => {
  const { probe } = probeOver([node(10, 1, 0, null, null)], [node(10, 1, 0, null, null)]);
  expect((await probe.sample([root(10)]))[0]?.summary).toContain("exited children not measured");
});

it("#1168 带回进程树里每个进程的命令行，一次读完；读不到命令行不影响 CPU", async () => {
  const { probe, argvReads } = probeOver([node(10, 1, 0), node(11, 10, 0), node(90, 1, 0)], [node(10, 1, 0), node(11, 10, 0), node(90, 1, 0)]);
  expect((await probe.sample([root(10)]))[0]?.processes).toEqual([{ pid: 10, ppid: 1, argv: ["cmd10"] }, { pid: 11, ppid: 10, argv: ["cmd11"] }]);
  expect(argvReads, "只读问到的树，只读一次").toEqual([[10, 11]]);
  const broken = createProcessTreeCpuProbe({
    readTable: () => Promise.resolve([node(10, 1, 0)]), readArgv: () => Promise.reject(new Error("ps failed")),
    wait: () => Promise.resolve(), monotonicNowMs: () => 0,
  });
  expect((await broken.sample([root(10)]))[0]).toMatchObject({ active: false, processes: [{ pid: 10, ppid: 1, argv: [] }] });
});

it("#1168 macOS：ps 列出的命令行拆成参数，读不懂的行跳过", () => {
  expect(parsePsArgvTable("   10 /bin/bash /opt/bin/orca-heavy pnpm lint\n  11 gh run watch 123\nodd\n")).toEqual(new Map([
    [10, ["/bin/bash", "/opt/bin/orca-heavy", "pnpm", "lint"]], [11, ["gh", "run", "watch", "123"]],
  ]));
});
