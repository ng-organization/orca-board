import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { createLocalProcessProbe } from "./process-tree.ts";

const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

it("createLocalProcessProbe subtree query finds self and child without scanning unrelated PID 1 and coalesces concurrent calls", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  spawned.push(child);
  await once(child, "spawn");
  expect(child.pid).toBeDefined();
  const childPid = child.pid ?? 0;

  const probe = createLocalProcessProbe();
  const p1 = probe.listProcesses({ rootPid: process.pid, foregroundPid: process.pid });
  const p2 = probe.listProcesses({ rootPid: process.pid, foregroundPid: process.pid });
  expect(p1).toBe(p2);

  const nodes = await p1;
  const pids = nodes.map((n) => n.pid);
  expect(pids).toContain(process.pid);
  expect(pids).toContain(childPid);
  expect(pids).not.toContain(1);
});
