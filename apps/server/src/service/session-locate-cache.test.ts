import { AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, MachineCodeSchema, RemoteRepoProjectIdSchema, TerminalIdSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { SessionLocateResult, SessionLocateTarget, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const SESS_1 = ConversationSessionIdSchema.parse("sess-cache-1");
const SESS_2 = ConversationSessionIdSchema.parse("sess-cache-2");
const LOCATED_1: SessionLocateResult = {
  kind: "located",
  session: { provider: "agy", sessionId: SESS_1, filePath: "/virtual/a.jsonl", fullFilePath: null, fileExists: true },
};
const LOCATED_2: SessionLocateResult = {
  kind: "located",
  session: { provider: "agy", sessionId: SESS_2, filePath: "/virtual/b.jsonl", fullFilePath: null, fileExists: true },
};

function makeTarget(overrides?: Partial<SessionLocateTarget>): SessionLocateTarget {
  return {
    provider: "agy",
    machineCode: LOCAL_MACHINE_CODE,
    hcMachineName: null,
    machineConnected: true,
    rootPid: 100,
    foregroundPid: 200,
    cwd: "/workspace/demo",
    ...overrides,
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
      id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local",
      projectId: PROJECT_ID, name: overrides?.name ?? "worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: "agy", status: overrides?.status ?? "idle", waitingKind: null,
      statusSince: "2026-12-20T09:00:00.000Z", activity: null, turnSeq: overrides?.turnSeq ?? 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal: {
      address: "t1", name: overrides?.name ?? "worker", parent: null, labels: {}, argv: ["agy"], state: "live",
      cwd: "/workspace/demo", created_ms: 1_766_000_000_000, title: "", turn: overrides?.turnSeq ?? 1,
      reported: true, pid: rootPid, status: { state: "idle" },
      foreground: { name: "agy", pid: foregroundPid, argv: ["agy"], cwd: "/workspace/demo" },
    },
    hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

it("shouldRecheckForLifecycle only triggers when status, turnSeq, rootPid, or foregroundPid changes", () => {
  const locator: SessionLocatorPort = { locate: vi.fn() };
  const cache = new SessionLocateCache(locator);

  expect(cache.shouldRecheckForLifecycle(AGENT_1, "idle", 1, makeRuntime())).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "idle", 1, makeRuntime({ name: "renamed" }))).toBe(false);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 1, makeRuntime({ status: "working" }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101, foregroundPid: 201 }))).toBe(true);
  expect(cache.shouldRecheckForLifecycle(AGENT_1, "working", 2, makeRuntime({ status: "working", turnSeq: 2, rootPid: 101, foregroundPid: 201 }))).toBe(false);
});

it("coalesces identical non-presend calls per agent without blocking other agents", async () => {
  const d1 = deferred<SessionLocateResult>();
  let calls = 0;
  const locateMock = vi.fn(() => {
    calls += 1;
    return calls === 1 ? d1.promise : Promise.resolve(LOCATED_2);
  });
  const cache = new SessionLocateCache({ locate: locateMock });

  const p1 = cache.locate(AGENT_1, makeTarget(), "initial");
  const p2 = cache.locate(AGENT_1, makeTarget(), "read");
  const pOther = cache.locate(AGENT_2, makeTarget(), "initial");
  expect(locateMock).toHaveBeenCalledTimes(2);
  expect(await pOther).toEqual(LOCATED_2);
  d1.resolve(LOCATED_1);
  expect(await Promise.all([p1, p2])).toEqual([LOCATED_1, LOCATED_1]);
});

it("isolates presend and different target fingerprints from in-flight coalescing", async () => {
  const gates = [deferred<SessionLocateResult>(), deferred<SessionLocateResult>(), deferred<SessionLocateResult>(), deferred<SessionLocateResult>()];
  let idx = 0;
  const locateMock = vi.fn(() => {
    const g = gates[idx];
    idx += 1;
    if (g === undefined) throw new Error("unexpected extra locate call");
    return g.promise;
  });
  const cache = new SessionLocateCache({ locate: locateMock });

  const pNormal = cache.locate(AGENT_1, makeTarget({ rootPid: 100 }), "read");
  const pPresend = cache.locate(AGENT_1, makeTarget({ rootPid: 100 }), "presend");
  const pNewPid = cache.locate(AGENT_1, makeTarget({ rootPid: 999 }), "read");
  const pRemote = cache.locate(AGENT_1, makeTarget({ machineCode: MachineCodeSchema.parse("m2") }), "read");
  expect(locateMock).toHaveBeenCalledTimes(4);

  for (const g of gates) g.resolve(LOCATED_1);
  await Promise.all([pNormal, pPresend, pNewPid, pRemote]);
});

it("does not write back stale in-flight results after delete or clear", async () => {
  const dDelete = deferred<SessionLocateResult>();
  const dClear = deferred<SessionLocateResult>();
  const locateMock = vi.fn()
    .mockReturnValueOnce(dDelete.promise)
    .mockResolvedValueOnce(LOCATED_2)
    .mockReturnValueOnce(dClear.promise)
    .mockResolvedValueOnce(LOCATED_2);
  const cache = new SessionLocateCache({ locate: locateMock });

  const staleAfterDelete = cache.locate(AGENT_1, makeTarget(), "initial");
  cache.delete(AGENT_1);
  dDelete.resolve(LOCATED_1);
  expect(await staleAfterDelete).toEqual(LOCATED_1);
  expect(await cache.locate(AGENT_1, makeTarget(), "read")).toEqual(LOCATED_2);
  expect(locateMock).toHaveBeenCalledTimes(2);

  const staleAfterClear = cache.locate(AGENT_2, makeTarget(), "initial");
  cache.clear();
  dClear.resolve(LOCATED_1);
  expect(await staleAfterClear).toEqual(LOCATED_1);
  expect(await cache.locate(AGENT_2, makeTarget(), "read")).toEqual(LOCATED_2);
  expect(locateMock).toHaveBeenCalledTimes(4);
});

it("does not cache thrown errors and clears inflight so the next call retries", async () => {
  const locateMock = vi.fn()
    .mockRejectedValueOnce(new Error("boom"))
    .mockResolvedValueOnce(LOCATED_1);
  const cache = new SessionLocateCache({ locate: locateMock });

  await expect(cache.locate(AGENT_1, makeTarget(), "initial")).rejects.toThrow("boom");
  expect(await cache.locate(AGENT_1, makeTarget(), "read")).toEqual(LOCATED_1);
  expect(locateMock).toHaveBeenCalledTimes(2);
});
