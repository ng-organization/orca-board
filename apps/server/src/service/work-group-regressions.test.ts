import {
  ProjectIdSchema,
  WorkGroupDocGroupIdSchema,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrClientPort, HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { deliverWorkGroupReport } from "./work-group-inbox.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import { acquireSlotInDoc, listSlotsFromDoc } from "./work-group-slots.ts";
import { buildMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";

const REPO_PROJECT = ProjectIdSchema.parse("repo:abcdef0123456789");
const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-805-r1test");
const tearDowns: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

async function setupService(core: FakeWorkGroupCore, overrideClient?: HerdrClientPort) {
  const loaded = await loadOrchestrationConfig();
  const logger = createNoopLogger();
  const warnings: string[] = [];
  const spyLogger = { ...logger, warn: (event: string) => { warnings.push(event); } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 });
  const client = overrideClient ?? core.client;
  const boardService = createBoardService({
    herdrClient: client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger: spyLogger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient: client, herdrDispatch: core.dispatch, boardService, store, configVersion: loaded.version, logger: spyLogger,
  });
  tearDowns.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  return { boardService, store, service, warnings };
}

it("overwrites same-seq recoveredFromLabel placeholder when structured HTTP decide report arrives and deduplicates repeat HTTP", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-overwrite");
  await core.addTerminal("m1:t1");
  await core.addTerminal("m2:t5", { group: GROUP_ID, "orca.role": "worker" });
  const { boardService, store } = await setupService(core);
  await boardService.start();
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: REPO_PROJECT, issueNumber: 805, leadTerminalId: "m1:t1",
    configVersion: "a".repeat(64), createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  const machineCtx = buildMachineLookupFromViews({
    boardService, store, machines: await core.client.listMachines(), nowIso: "2026-12-19T00:00:00.000Z",
  });
  const resolved = resolveTerminalRef("m2:t5", machineCtx);
  const woken: string[] = [];

  const labelOut = await deliverWorkGroupReport({
    herdrClient: core.client, herdrDispatch: core.dispatch, groupId: GROUP_ID, fromRef: "m2:t5", resolvedMember: resolved,
    role: "worker", seq: 2, kind: "decide", summary: "Recovered decide report #2 from m2:t5", links: ["pr#2"],
    recoveredFromLabel: true, nowIso: "2026-12-19T00:00:01.000Z", machineCtx, onReportAdvanced: (gid) => { woken.push(gid); },
  });
  expect(labelOut).toEqual({ ok: true, deduplicated: false, deliveredReportSeq: 2 });

  const httpOut = await deliverWorkGroupReport({
    herdrClient: core.client, herdrDispatch: core.dispatch, groupId: GROUP_ID, fromRef: "m2:t5", resolvedMember: resolved,
    role: "worker", seq: 2, kind: "decide", summary: "Use Redis? -> Yes (low latency)", links: ["pr#2"],
    recoveredFromLabel: false, nowIso: "2026-12-19T00:00:02.000Z", machineCtx, onReportAdvanced: (gid) => { woken.push(gid); },
  });
  expect(httpOut).toEqual({ ok: true, deduplicated: false, deliveredReportSeq: 2 });
  expect(woken).toEqual([GROUP_ID, GROUP_ID]);
  expect(core.sendsTo("m1:t1")).toHaveLength(2);
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value);
  expect(inbox.entries).toHaveLength(1);
  expect(inbox.entries[0]?.recoveredFromLabel).toBe(false);
  expect(inbox.entries[0]?.summary).toBe("Use Redis? -> Yes (low latency)");

  const dupOut = await deliverWorkGroupReport({
    herdrClient: core.client, herdrDispatch: core.dispatch, groupId: GROUP_ID, fromRef: "m2:t5", resolvedMember: resolved,
    role: "worker", seq: 2, kind: "decide", summary: "Duplicate ignored", links: ["pr#2"],
    recoveredFromLabel: false, nowIso: "2026-12-19T00:00:03.000Z", machineCtx, onReportAdvanced: (gid) => { woken.push(gid); },
  });
  expect(dupOut).toEqual({ ok: true, deduplicated: true, deliveredReportSeq: 2 });
  expect(woken).toHaveLength(2);
  expect(core.sendsTo("m1:t1")).toHaveLength(2);
});

it("never auto-reclaims a remote slot when boardService cached connected but listTerminals omits that machine", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-strict-snapshot");
  await core.addTerminal("m2:t10");
  await core.addTerminal("m1:t11");
  let omitRemoteInList = false;
  let listCalls = 0;
  const baseGetDoc = core.client.getDoc !== undefined ? core.client.getDoc.bind(core.client) : undefined;
  const wrappedClient: HerdrClientPort = {
    start: (h) => core.client.start(h),
    listTerminals: async (all) => {
      listCalls += 1;
      const res = await core.client.listTerminals(all);
      if (!omitRemoteInList) return res;
      return { terminals: res.terminals.filter((t) => !t.address.startsWith("box2/")), hidden_finished: 0, machines: [] };
    },
    listMachines: () => core.client.listMachines(),
    execOnMachine: (p) => core.client.execOnMachine(p),
    isConnected: () => core.client.isConnected(),
    close: () => core.client.close(),
    ...(baseGetDoc !== undefined ? { getDoc: (p) => baseGetDoc(p) } : {}),
  };
  const { boardService, store, service } = await setupService(core, wrappedClient);
  await boardService.start();
  expect(boardService.listMachineStates().some((m) => m.machineCode === "m2" && m.state === "connected")).toBe(true);
  const machineCtx = buildMachineLookupFromViews({
    boardService, store, machines: await core.client.listMachines(), nowIso: "2026-12-19T00:00:00.000Z",
  });
  const scope = "resource:box2-core-id:gemini_app";
  await acquireSlotInDoc({ herdrClient: wrappedClient, herdrDispatch: core.dispatch }, { scope, holder: "m2:t10" }, machineCtx);
  await acquireSlotInDoc({ herdrClient: wrappedClient, herdrDispatch: core.dispatch }, { scope, holder: "m1:t11" }, machineCtx);

  omitRemoteInList = true;
  const callsBefore = listCalls;
  const staleMachines: HerdrMachineView[] = [
    { id: "box2-core-id", name: "box2", target: "ssh://box2", host: "box2", version: "1.0.0", session: "s2", state: "connected" },
  ];
  await service.handleHerdrSnapshot({ source: "reconnect", seq: 99, terminals: [], machines: staleMachines });
  expect(listCalls).toBe(callsBefore + 1);
  const listed = await listSlotsFromDoc(wrappedClient, machineCtx);
  expect(listed.slots[0]?.holders.map((h) => h.holder)).toEqual(["m2:t10"]);
  expect(listed.slots[0]?.queue.map((q) => q.holder)).toEqual(["m1:t11"]);
});

it("continues reconciling remaining snapshot terminals when one terminal throws", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-snap-isolate");
  await core.addTerminal("m1:t1");
  await core.addTerminal("m1:t2", { group: GROUP_ID, "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1", "orca.report.ref": "pr#1" });
  const { service, warnings } = await setupService(core);
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: REPO_PROJECT, issueNumber: 805, leadTerminalId: "m1:t1",
    configVersion: "a".repeat(64), createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  const badTerm: HerdrTerminal = {
    address: "bad/t0", parent: null, labels: { group: GROUP_ID, "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1" },
    argv: [], cwd: "/", state: "live", created_ms: 0, title: "bad", turn: 0, reported: false,
  };
  const goodTerm: HerdrTerminal = {
    address: "t2", parent: null, labels: { group: GROUP_ID, "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1", "orca.report.ref": "pr#1" },
    argv: [], cwd: "/", state: "live", created_ms: 0, title: "good", turn: 0, reported: false,
  };
  const origGetDoc = core.client.getDoc !== undefined ? core.client.getDoc.bind(core.client) : undefined;
  vi.spyOn(core.client, "getDoc").mockImplementation((p) => {
    if (p.name === "owg-wg-805-badbad") return Promise.reject(new Error("single terminal failure"));
    if (origGetDoc === undefined) return Promise.reject(new Error("no getDoc"));
    return origGetDoc(p);
  });
  const badTermWithGroup: HerdrTerminal = {
    ...badTerm,
    labels: { group: "wg-805-badbad", "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1" },
  };
  await service.handleHerdrSnapshot({ source: "reconnect", seq: 2, terminals: [badTermWithGroup, goodTerm], machines: [] });
  expect(warnings.some((w) => w.includes("terminal"))).toBe(true);
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value);
  expect(inbox.entries.map((e) => e.from)).toEqual(["m1:t2"]);
});

it("returns reason=aborted when waitWorkGroup signal aborts before terminal.wait finishes", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-wait-abort");
  await core.addTerminal("m1:t1");
  const { service } = await setupService(core);
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: REPO_PROJECT, issueNumber: 805, leadTerminalId: "m1:t1",
    configVersion: "a".repeat(64), createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  vi.spyOn(core.client, "waitTerminal").mockImplementation(() => new Promise(() => undefined));
  const controller = new AbortController();
  const promise = service.waitWorkGroup({ kind: "owner" }, { groupId: GROUP_ID, timeoutSeconds: 30 }, controller.signal);
  controller.abort();
  expect(await promise).toMatchObject({ ok: true, output: { reason: "aborted", ended: false } });
});

it("promotes queued waiters immediately when acquireSlotInDoc increases limit", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-limit-promote");
  await core.addTerminal("m1:t1");
  await core.addTerminal("m1:t2");
  await core.addTerminal("m1:t3");
  const { boardService, store } = await setupService(core);
  const machineCtx = buildMachineLookupFromViews({ boardService, store, machines: [], nowIso: "2026-12-19T00:00:00.000Z" });
  const deps = { herdrClient: core.client, herdrDispatch: core.dispatch };
  const scope = "resource:m1:gpu";
  await acquireSlotInDoc(deps, { scope, holder: "m1:t1", limit: 1 }, machineCtx);
  await acquireSlotInDoc(deps, { scope, holder: "m1:t2" }, machineCtx);
  await acquireSlotInDoc(deps, { scope, holder: "m1:t3" }, machineCtx);
  await acquireSlotInDoc(deps, { scope, holder: "m1:t1", limit: 2 }, machineCtx);
  const listed = await listSlotsFromDoc(core.client, machineCtx);
  expect(listed.slots[0]?.holders.map((h) => h.holder)).toEqual(["m1:t1", "m1:t2"]);
  expect(listed.slots[0]?.queue.map((q) => q.holder)).toEqual(["m1:t3"]);
});
