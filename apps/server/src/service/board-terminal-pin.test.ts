import {
  AgentIdSchema,
  TerminalIdSchema,
  deriveRemoteProjectId,
  type AgentId,
  type ProjectSummary,
  type TerminalId,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrMachineView,
  HerdrSetTerminalLabelsParams,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { ORCA_PINNED_LABEL, parseOrcaPinnedLabel } from "./pin-label.ts";

const AI_ID = TerminalIdSchema.parse("m1:t1");
const SHELL_ID = TerminalIdSchema.parse("m1:t2");
const REMOTE_ID = TerminalIdSchema.parse("m2:t1");
const CREATED_MS = Date.parse("2026-12-09T08:00:00.000Z");

function makeAiTerminal(address: string, labels: Record<string, string> = {}): HerdrTerminal {
  return {
    address, name: "t1", parent: null, labels, argv: ["claude"], cwd: "/repo/demo",
    state: "live", created_ms: CREATED_MS, title: "", turn: 2, reported: true,
    status: { state: "done", app: "claude-code", msg: "Done" }, status_ms: CREATED_MS + 5_000, foreground: null,
  };
}

function makeShellTerminal(address: string, labels: Record<string, string> = {}): HerdrTerminal {
  return {
    address, name: "t2", parent: null, labels, argv: ["zsh"], cwd: "/repo/demo",
    state: "live", created_ms: CREATED_MS + 60_000, title: "zsh", turn: 0, reported: false, status: null,
    foreground: { pid: 1002, name: "zsh", argv: ["zsh"], cwd: "/repo/demo" },
  };
}

function makeRemoteMachine(state: HerdrMachineView["state"] = "connected"): HerdrMachineView {
  return {
    name: "box2", target: "ssh", id: "box2-id", host: "box2.invalid",
    session: null, version: "0.1.23", state,
  };
}

class InMemoryPinHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  holdWrites = false;
  releaseNextWrite: (() => void) | null = null;
  failNextKind: string | null = null;
  machines: HerdrMachineView[];
  readonly terminals = new Map<string, HerdrTerminal>();
  readonly labelCalls: HerdrSetTerminalLabelsParams[] = [];

  constructor(initial: readonly HerdrTerminal[], machines: readonly HerdrMachineView[] = []) {
    for (const t of initial) this.terminals.set(t.address, t);
    this.machines = [...machines];
  }
  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [...this.terminals.values()], machines: this.machines });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [...this.terminals.values()], hidden_finished: 0, machines: this.machines });
  }
  listMachines() { return Promise.resolve(this.machines); }
  execOnMachine() { return Promise.resolve(fakeHcExecResult({ ms: 1 })); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
  async setTerminalLabels(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal> {
    this.labelCalls.push(params);
    if (this.holdWrites) await new Promise<void>((resolve) => { this.releaseNextWrite = resolve; });
    if (this.failNextKind !== null) {
      const kind = this.failNextKind;
      this.failNextKind = null;
      throw new HerdrRpcError(-32000, kind, { kind });
    }
    const existing = this.terminals.get(params.terminal);
    if (existing === undefined) throw new HerdrRpcError(-32000, "not_found", { kind: "not_found" });
    const nextLabels = { ...existing.labels };
    for (const [k, v] of Object.entries(params.labels)) {
      if (v === "") Reflect.deleteProperty(nextLabels, k);
      else nextLabels[k] = v;
    }
    const updated: HerdrTerminal = { ...existing, labels: nextLabels };
    this.terminals.set(params.terminal, updated);
    return updated;
  }
}

function repoResolver(): ProjectResolverPort {
  const repoId = deriveRemoteProjectId("git@github.com:org/demo.git");
  if (repoId === null) throw new Error("invalid repo url");
  const summary: ProjectSummary = { kind: "remote_repo", id: repoId, machineCode: null, name: "demo" };
  return {
    resolveProject: () => Promise.resolve(summary),
    lookupRemoteRepo: (projectId) => Promise.resolve(projectId === repoId ? "github.com/org/demo" : null),
    clearCache(): void { /* no-op */ },
  };
}

function callPin(svc: BoardService, id: TerminalId, pinned: boolean) {
  if (svc.pinTerminal === undefined) throw new Error("pinTerminal missing");
  return svc.pinTerminal(id, pinned);
}

function callRename(svc: BoardService, id: AgentId, name: string) {
  if (svc.renameAgent === undefined) throw new Error("renameAgent missing");
  return svc.renameAgent(id, name);
}

async function bootPinBoard(options?: {
  readonly terminals?: readonly HerdrTerminal[];
  readonly machines?: readonly HerdrMachineView[];
}) {
  let clock = 1_797_314_000_123;
  const herdr = new InMemoryPinHerdrClient(
    options?.terminals ?? [makeAiTerminal("t1"), makeShellTerminal("t2")],
    options?.machines ?? [],
  );
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const svc = createBoardService({
    herdrClient: herdr, projectResolver: repoResolver(), store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 }),
    logger: createNoopLogger(), activityThrottleMs: 100, crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000, now: () => new Date(clock),
  });
  await svc.start();
  return {
    herdr, svc,
    advanceClock: (deltaMs: number) => { clock += deltaMs; },
    flush: () => new Promise<void>((resolve) => setImmediate(resolve)),
    stop: async () => {
      herdr.holdWrites = false;
      herdr.releaseNextWrite?.();
      try {
        await svc.stop();
      } finally {
        store.close();
      }
    },
  };
}

it("parseOrcaPinnedLabel accepts positive decimal ms within 4-digit ISO years and rejects empty or invalid values", () => {
  expect(ORCA_PINNED_LABEL).toBe("orca.pinned");
  expect(parseOrcaPinnedLabel({})).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "0" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "-100" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "0123" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "abc" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "999999999999999" })).toBeNull();
  expect(parseOrcaPinnedLabel({ "orca.pinned": "1796113815123" })).toBe("2026-12-01T08:30:15.123Z");
});

it("deduplicates concurrent first-time pin(true) calls while unpinned and pins/unpins AI and plain terminals", async () => {
  const { herdr, svc, advanceClock, flush, stop } = await bootPinBoard();
  try {
    herdr.holdWrites = true;
    const concurrentPin = Promise.all([callPin(svc, AI_ID, true), callPin(svc, AI_ID, true)]);
    await flush();
    expect(herdr.labelCalls).toHaveLength(1);
    advanceClock(5_000);
    herdr.holdWrites = false;
    herdr.releaseNextWrite?.();

    const expectedFirst = {
      ok: true, output: { terminalId: AI_ID, pinnedAt: new Date(1_797_314_000_123).toISOString() },
    };
    const [firstAi, secondAi] = await concurrentPin;
    expect(firstAi).toEqual(expectedFirst);
    expect(secondAi).toEqual(expectedFirst);
    expect(herdr.labelCalls).toHaveLength(1);

    advanceClock(5_000);
    expect(await callPin(svc, AI_ID, true)).toEqual(expectedFirst);
    expect(herdr.labelCalls).toHaveLength(1);

    const shellPin = await callPin(svc, SHELL_ID, true);
    expect(shellPin).toEqual({
      ok: true, output: { terminalId: SHELL_ID, pinnedAt: new Date(1_797_314_010_123).toISOString() },
    });
    const group = svc.listAgents({ kind: "owner" }).projects[0];
    expect(group?.agents[0]?.pinnedAt).toBe(new Date(1_797_314_000_123).toISOString());
    expect(group?.terminals?.[0]?.pinnedAt).toBe(new Date(1_797_314_010_123).toISOString());

    expect(await callPin(svc, AI_ID, false)).toEqual({ ok: true, output: { terminalId: AI_ID, pinnedAt: null } });
    expect(await callPin(svc, SHELL_ID, false)).toEqual({ ok: true, output: { terminalId: SHELL_ID, pinnedAt: null } });
    const afterGroup = svc.listAgents({ kind: "owner" }).projects[0];
    expect(Object.hasOwn(afterGroup?.agents[0] ?? {}, "pinnedAt")).toBe(false);
    expect(Object.hasOwn(afterGroup?.terminals?.[0] ?? {}, "pinnedAt")).toBe(false);
  } finally {
    await stop();
  }
});

it("streams pinnedAt changes over subscribeEvents for API writes and external label events", async () => {
  const { herdr, svc, stop } = await bootPinBoard();
  const ac = new AbortController();
  try {
    const iterator = svc.subscribeEvents(undefined, ac.signal);
    expect((await iterator.next()).value?.kind).toBe("snapshot");

    await callPin(svc, AI_ID, true);
    expect((await iterator.next()).value).toMatchObject({
      kind: "agent_upserted", agent: { id: AI_ID, pinnedAt: new Date(1_797_314_000_123).toISOString() },
    });

    await herdr.handlers?.onEvent({
      seq: 2, type: "labels", terminal: "t2", data: { labels: { [ORCA_PINNED_LABEL]: "1796113815123" } },
    });
    expect((await iterator.next()).value).toMatchObject({
      kind: "terminal_upserted", terminal: { id: SHELL_ID, pinnedAt: "2026-12-01T08:30:15.123Z" },
    });

    await herdr.handlers?.onEvent({ seq: 3, type: "labels", terminal: "t2", data: { labels: {} } });
    const shellClearEvt = await iterator.next();
    expect(shellClearEvt.value?.kind).toBe("terminal_upserted");
    expect(
      shellClearEvt.value?.kind === "terminal_upserted" && Object.hasOwn(shellClearEvt.value.terminal, "pinnedAt"),
    ).toBe(false);
  } finally {
    ac.abort();
    await stop();
  }
});

it("preserves in-flight turn updates and refuses to resurrect removed terminals", async () => {
  const { herdr, svc, flush, stop } = await bootPinBoard();
  try {
    herdr.holdWrites = true;
    const pinning = callPin(svc, AI_ID, true);
    await flush();
    await herdr.handlers?.onEvent({ seq: 2, type: "turn", terminal: "t1", data: { turn: 5 } });
    herdr.releaseNextWrite?.();
    expect((await pinning).ok).toBe(true);
    const summary = svc.getAgentRuntime(AgentIdSchema.parse(AI_ID))?.summary;
    expect(summary?.turnSeq).toBe(5);
    expect(summary?.pinnedAt).toBe(new Date(1_797_314_000_123).toISOString());

    const unpinningRemoved = callPin(svc, SHELL_ID, true);
    await flush();
    await herdr.handlers?.onEvent({ seq: 3, type: "removed", terminal: "t2", data: null });
    herdr.releaseNextWrite?.();
    expect(await unpinningRemoved).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: SHELL_ID });
    expect(svc.getTerminalRuntime(SHELL_ID)).toBeNull();
  } finally {
    await stop();
  }
});

it("returns TERMINAL_NOT_FOUND when an already-pinned terminal exits normally while pin(true) is queued", async () => {
  const { herdr, svc, flush, stop } = await bootPinBoard({
    terminals: [makeAiTerminal("t1", { [ORCA_PINNED_LABEL]: "1796113815123" })],
  });
  try {
    herdr.holdWrites = true;
    const inflightRename = callRename(svc, AgentIdSchema.parse(AI_ID), "worker");
    await flush();
    expect(herdr.labelCalls).toHaveLength(1);

    const queuedRepin = callPin(svc, AI_ID, true);
    await herdr.handlers?.onEvent({
      seq: 2, type: "finished", terminal: "t1", data: { exit_code: 0 },
    });

    herdr.holdWrites = false;
    herdr.releaseNextWrite?.();
    await inflightRename;

    expect(await queuedRepin).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: AI_ID });
    expect(herdr.labelCalls).toHaveLength(1);
  } finally {
    await stop();
  }
});

it("preserves pinnedAt across remote machine reachability transitions and rechecks connectivity after queueing", async () => {
  const { herdr, svc, flush, stop } = await bootPinBoard({
    terminals: [
      makeAiTerminal("box2/t1", { [ORCA_PINNED_LABEL]: "1796113815123" }),
      makeShellTerminal("box2/t2", { [ORCA_PINNED_LABEL]: "1796113815999" }),
    ],
    machines: [makeRemoteMachine("connected")],
  });
  try {
    herdr.holdWrites = true;
    const inflightRename = callRename(svc, AgentIdSchema.parse(REMOTE_ID), "worker");
    await flush();
    expect(herdr.labelCalls).toHaveLength(1);

    const queuedRepin = callPin(svc, REMOTE_ID, true);
    const queuedUnpin = callPin(svc, REMOTE_ID, false);
    herdr.machines = [makeRemoteMachine("unreachable")];
    await svc.pollMachinesOnce();

    herdr.holdWrites = false;
    herdr.releaseNextWrite?.();
    await inflightRename;

    expect(await queuedRepin).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });
    expect(await queuedUnpin).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });
    expect(herdr.labelCalls).toHaveLength(1);

    const offlineGroup = svc.listAgents({ kind: "owner" }).projects[0];
    expect(offlineGroup?.agents[0]?.machineReachable).toBe(false);
    expect(offlineGroup?.agents[0]?.pinnedAt).toBe("2026-12-01T08:30:15.123Z");
    expect(offlineGroup?.terminals?.[0]?.machineReachable).toBe(false);
    expect(offlineGroup?.terminals?.[0]?.pinnedAt).toBe("2026-12-01T08:30:15.999Z");

    herdr.machines = [makeRemoteMachine("connected")];
    await svc.pollMachinesOnce();
    herdr.failNextKind = "unavailable";
    expect(await callPin(svc, REMOTE_ID, false)).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });
  } finally {
    await stop();
  }
});
