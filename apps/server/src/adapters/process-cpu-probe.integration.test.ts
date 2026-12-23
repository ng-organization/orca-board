import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { createProcessTreeCpuProbe } from "./process-cpu-probe.ts";

const children: ChildProcess[] = [];

/** 起一棵单独进程组的真进程树：根 sh 等着，底下的子进程干 `body`。 */
function spawnTree(body: string): number {
  const child = spawn("/bin/sh", ["-c", `(${body}) & wait`], { detached: true, stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("spawn failed");
  return child.pid;
}

afterEach(() => {
  for (const child of children.splice(0)) if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
});

it("#1168 本机实现：底下子进程忙循环算活跃，只在睡的不算，没有的进程如实写", async () => {
  const busy = spawnTree("while :; do :; done");
  const idle = spawnTree("sleep 30");
  const readings = await createProcessTreeCpuProbe().sample([
    { rootPid: busy, foregroundPid: null }, { rootPid: idle, foregroundPid: null }, { rootPid: 2 ** 30, foregroundPid: null },
  ]);
  expect(readings.map((r) => r.active)).toEqual([true, false, false]);
  expect(readings[1]?.summary).toMatch(/^idle: 0% CPU/u);
  expect(readings[2]?.summary).toContain("is not running");
});

it("#1168 本机实现：一串短命令首尾相接，每个都活不过采样窗，也算活跃", async () => {
  const chain = spawnTree("while :; do timeout 0.1 sh -c 'while :; do :; done'; done");
  const [reading] = await createProcessTreeCpuProbe().sample([{ rootPid: chain, foregroundPid: null }]);
  expect(reading?.active, reading?.summary).toBe(true);
  expect(reading?.processes.some(({ argv }) => argv[0] === "/bin/sh")).toBe(true);
});
