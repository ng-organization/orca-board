import { AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { SessionLocateResult, SessionLocateTarget, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const SESS_1 = ConversationSessionIdSchema.parse("sess-cache-1");

function makeTarget(rootPid = 100, foregroundPid = 200): SessionLocateTarget {
  return {
    provider: "agy",
    machineCode: LOCAL_MACHINE_CODE,
    hcMachineName: null,
    machineConnected: true,
    rootPid,
    foregroundPid,
    cwd: "/workspace/demo",
  };
}

function makeRuntime(overrides?: {
  readonly status?: Exclude<AgentRuntimeTarget["summary"]["status"], "waiting">;
  readonly turnSeq?: number;
  readonly rootPid?: number;
  readonly foregroundPid?: number;
  readonly name?: string;
}): AgentRuntimeTarget {
  const rootPid = overrides?.rootPid ?? 100;
  const foregroundPid = overrides?.foregroundPid ?? 200;
  return {
    summary: {
      id: AGENT_1,
      terminalId: TerminalIdSchema.parse(AGENT_1),
      machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local",
      projectId: PROJECT_ID,
      name: overrides?.name ?? "worker",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "agy",
      status: overrides?.status ?? "idle",
      waitingKind: null,
      statusSince: "2026-12-20T09:00:00.000Z",
      activity: null,
      turnSeq: overrides?.turnSeq ?? 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal: {
      address: "t1",
      name: overrides?.name ?? "worker",
      parent: null,
      labels: {},
      argv: ["agy"],
      state: "live",
      cwd: "/workspace/demo",
      created_ms: 1_766_000_000_000,
      title: "",
      turn: overrides?.turnSeq ?? 1,
      reported: true,
      pid: rootPid,
      status: { state: "idle" },
      foreground: { name: "agy", pid: foregroundPid, argv: ["agy"], cwd: "/workspace/demo" },
    },
    hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true },
  };
}

it("shouldRecheckForLifecycle only triggers when status, turnSeq, rootPid, or foregroundPid changes", () => {
  const locator: SessionLocatorPort = { locate: vi.fn() };
  const cache = new SessionLocateCache(locator);

  expect(cache.shouldRecheckForLifecycle(AGENT_1, "idle", 1, makeRuntime())).toBe(true);
  // Same status/turnSeq/pids (e.g. rename or pin updated event) -> no recheck
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "idle", 1, makeRuntime({ name: "renamed" }))).toBe(false);
  // Each tracked field triggers one recheck
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 1, makeRuntime({ status: "working" }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101, foregroundPid: 201 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101, foregroundPid: 201 }))).toBe(false);
});

it("coalesces concurrent locate calls per agent without blocking other agents and clears on delete", async () => {
  let resolveFirst: ((res: SessionLocateResult) => void) = () => undefined;
  const located: SessionLocateResult = {
    kind: "located",
    session: { provider: "agy", sessionId: SESS_1, filePath: "/virtual/a.jsonl", fullFilePath: null, fileExists: true },
  };
  let calls = 0;
  const locateMock = vi.fn(() => new Promise<SessionLocateResult>((resolve) => {
    calls += 1;
    if (calls === 1) { resolveFirst = resolve; return; }
    resolve(located);
  }));
  const cache = new SessionLocateCache({ locate: locateMock });

  const p1 = cache.locate(AGENT_1, makeTarget(), "initial");
  const p2 = cache.locate(AGENT_1, makeTarget(), "read");
  const pOther = cache.locate(AGENT_2, makeTarget(), "initial");
  expect(locateMock).toHaveBeenCalledTimes(2);
  expect(await pOther).toEqual(located);
  resolveFirst(located);
  expect(await Promise.all([p1, p2])).toEqual([located, located]);

  cache.delete(AGENT_1);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "idle", 1, makeRuntime())).toBe(true);
});
