import { expect, it } from "vitest";
import { stopRecordedInstanceProcesses, type InstanceRecord } from "./real-verify-instances.ts";

function makeRecord(overrides?: Partial<InstanceRecord>): InstanceRecord {
  return {
    instanceName: "escalate",
    hcSession: "orca-verify-escalate",
    pid: 9001,
    cliPid: null,
    cwd: "/virtual/worktree",
    ownedRuntimeDir: null,
    xdgStateHome: "/virtual/hc-state",
    xdgRuntimeDir: "/virtual/run",
    startedAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    pidStartTime: "Fri Dec 25 00:00:00 2026",
    ...overrides,
  };
}

it("escalates to SIGKILL when a recorded process ignores SIGTERM", async () => {
  const signals: string[] = [];
  let alive = true;
  let now = 0;

  const result = await stopRecordedInstanceProcesses(makeRecord(), {
    nowMs: () => now,
    checkPidAlive: () => alive,
    inspectProcess: () => "match",
    signalPid: (pid, signal) => {
      signals.push(`${String(pid)}:${signal}`);
      if (signal === "SIGKILL") alive = false;
      return true;
    },
    waitMs: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  });

  expect(result).toEqual({ ok: true, signaledPids: [9001] });
  expect(signals).toEqual(["9001:SIGTERM", "9001:SIGKILL"]);
});
