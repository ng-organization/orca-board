import {
  ProjectIdSchema,
  WorkGroupDocGroupIdSchema,
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type RoleEntry,
  type WorkGroupRoleIdentity,
} from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrSetTerminalLabelsParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { checkSetWorkGroupQueueAccess } from "./work-group-access.ts";
import { connectInboxPush } from "./work-group-inbox-changes.ts";
import { deliverWorkGroupReport } from "./work-group-inbox.ts";
import { setWorkGroupQueueInDocs, updateLeadIssueLabels } from "./work-group-queue.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-qretry");
const PROJECT_ID = ProjectIdSchema.parse("repo:abcdef0123456789");
const LEAD = "m1:t1";
const SHA = "a".repeat(64);
const NOW = "2026-12-21T00:00:00.000Z";
const EMPTY_CTX: MachineLookupContext = { byCode: new Map(), byName: new Map() };
const tearDowns: (() => void)[] = [];

afterEach(() => {
  while (tearDowns.length > 0) tearDowns.pop()?.();
});

async function setupQueuedCore(issues: readonly number[]) {
  const core = new FakeWorkGroupCore("/tmp/work-q-retry");
  await core.addTerminal(LEAD, { "orca.role": "lead", "orca.ticket": String(issues[0]), "orca.name": `lead-1098 #${String(issues[0])}` });
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: PROJECT_ID, issueNumber: issues[0], issueQueue: [...issues], completedIssues: [],
    leadTerminalId: LEAD, configVersion: SHA, createdAt: NOW, members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  tearDowns.push(() => { core.detach(); });
  return core;
}

function makeClientWithLabels(
  core: FakeWorkGroupCore,
  onLabel: (params: HerdrSetTerminalLabelsParams) => Promise<void>,
): HerdrClientPort {
  return {
    ...core.client,
    setTerminalLabels: async (params) => {
      await onLabel(params);
      await core.setLabels(params.terminal, params.labels);
      const found = (await core.client.listTerminals(true)).terminals.find((t) => t.address === params.terminal);
      if (found === undefined) throw new Error(`missing terminal ${params.terminal}`);
      return found;
    },
  };
}

function readRoster(core: FakeWorkGroupCore) {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
}

function readInbox(core: FakeWorkGroupCore) {
  return WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value);
}

it("rejects concurrent CAS queue-head mismatch with INVALID_INPUT without consuming seq or dirtying inbox", async () => {
  const core = await setupQueuedCore([101, 102, 103]);
  const client = makeClientWithLabels(core, () => Promise.resolve());
  core.injectConcurrentWrite(workGroupRosterDocName(GROUP_ID), (current) => ({
    ...WorkGroupRosterDocSchema.parse(current.value),
    issueNumber: 201,
    issueQueue: [201, 202],
  }));
  const res = await deliverWorkGroupReport({
    herdrClient: client, herdrDispatch: core.dispatch, groupId: GROUP_ID,
    fromRef: LEAD, resolvedMember: resolveTerminalRef(LEAD, EMPTY_CTX),
    role: "lead", seq: 1, kind: "done", summary: "done #101", links: ["https://example.com/pr/1"],
    recoveredFromLabel: false, nowIso: NOW, machineCtx: EMPTY_CTX, reportIssueNumber: 101,
  });
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "report.issueNumber" });
  expect(readInbox(core).entries).toEqual([]);
  const roster = readRoster(core);
  expect(roster.members).toEqual([]);
  expect(roster.pendingQueueAdvance).toBeUndefined();
  expect(roster.issueQueue).toEqual([201, 202]);
});

it("resumes pendingQueueAdvance when setTerminalLabels fails first, then completes and deduplicates replay", async () => {
  const core = await setupQueuedCore([101, 102, 103]);
  let labelAttempts = 0;
  const client = makeClientWithLabels(core, () => {
    labelAttempts += 1;
    if (labelAttempts === 1) return Promise.reject(new Error("label boom"));
    return Promise.resolve();
  });
  const baseParams = {
    herdrClient: client, herdrDispatch: core.dispatch, groupId: GROUP_ID,
    fromRef: LEAD, resolvedMember: resolveTerminalRef(LEAD, EMPTY_CTX),
    role: "lead", seq: 1, kind: "done" as const, summary: "done #101", links: ["https://example.com/pr/1"],
    recoveredFromLabel: false, nowIso: NOW, machineCtx: EMPTY_CTX, reportIssueNumber: 101,
  };

  await expect(deliverWorkGroupReport(baseParams)).rejects.toThrow("label boom");
  const mid = readRoster(core);
  expect(mid.issueQueue).toEqual([102, 103]);
  expect(mid.pendingQueueAdvance).toMatchObject({ from: LEAD, seq: 1, completedIssue: 101, nextIssue: 102 });
  expect(mid.members.find((m) => m.terminalId === LEAD)?.deliveredReportSeq ?? 0).toBe(0);

  const retry = await deliverWorkGroupReport(baseParams);
  expect(retry).toMatchObject({ ok: true, deduplicated: false, deliveredReportSeq: 1, queueAdvanced: { completedIssue: 101, nextIssue: 102 } });
  const after = readRoster(core);
  expect(after.issueQueue).toEqual([102, 103]);
  expect(after.pendingQueueAdvance).toBeUndefined();
  expect(after.members.find((m) => m.terminalId === LEAD)?.deliveredReportSeq).toBe(1);
  expect(readInbox(core).entries).toHaveLength(1);
  expect(core.sendsTo(LEAD)).toHaveLength(1);

  const replay = await deliverWorkGroupReport(baseParams);
  expect(replay).toEqual({ ok: true, deduplicated: true, deliveredReportSeq: 1, entryId: "t1#1" });
  expect(readRoster(core).issueQueue).toEqual([102, 103]);
  expect(core.sendsTo(LEAD)).toHaveLength(1);
});

it("resumes pendingQueueAdvance when sendToTerminal fails first without duplicating inbox or dequeuing next issue", async () => {
  const core = await setupQueuedCore([101, 102, 103]);
  const client = makeClientWithLabels(core, () => Promise.resolve());
  let sendAttempts = 0;
  const flakyDispatch: HerdrDispatchPort = {
    ...core.dispatch,
    sendToTerminal: (params) => {
      sendAttempts += 1;
      if (sendAttempts === 1) return Promise.reject(new Error("send boom"));
      return core.dispatch.sendToTerminal(params);
    },
  };
  const baseParams = {
    herdrClient: client, herdrDispatch: flakyDispatch, groupId: GROUP_ID,
    fromRef: LEAD, resolvedMember: resolveTerminalRef(LEAD, EMPTY_CTX),
    role: "lead", seq: 1, kind: "done" as const, summary: "done #101", links: ["https://example.com/pr/1"],
    recoveredFromLabel: false, nowIso: NOW, machineCtx: EMPTY_CTX, reportIssueNumber: 101,
  };

  await expect(deliverWorkGroupReport(baseParams)).rejects.toThrow("send boom");
  expect(readInbox(core).entries).toHaveLength(1);
  expect(readRoster(core).pendingQueueAdvance?.seq).toBe(1);

  const retry = await deliverWorkGroupReport(baseParams);
  expect(retry).toMatchObject({ ok: true, deduplicated: false, deliveredReportSeq: 1 });
  expect(readInbox(core).entries).toHaveLength(1);
  expect(readRoster(core).issueQueue).toEqual([102, 103]);
  expect(readRoster(core).pendingQueueAdvance).toBeUndefined();
  expect(core.sendsTo(LEAD)).toHaveLength(1);
});

describe("updateLeadIssueLabels and setWorkGroupQueueInDocs safeguards", () => {
  it("throws when setTerminalLabels is missing and refuses to mutate roster", async () => {
    const core = await setupQueuedCore([101]);
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    tearDowns.push(() => { store.close(); });
    const noLabelClient: HerdrClientPort = {
      start: (h) => core.client.start(h),
      listTerminals: (includeFinished) => core.client.listTerminals(includeFinished),
      listMachines: () => core.client.listMachines(),
      execOnMachine: (params) => core.client.execOnMachine(params),
      isConnected: () => core.client.isConnected(),
      close: () => core.client.close(),
      getDoc: (params) => {
        if (core.client.getDoc === undefined) throw new Error("getDoc unavailable");
        return core.client.getDoc(params);
      },
    };

    await expect(updateLeadIssueLabels({
      herdrClient: noLabelClient, terminals: [], leadTerminalId: LEAD, nextIssue: 202, machineCtx: EMPTY_CTX,
    })).rejects.toThrow(/setTerminalLabels/u);

    await expect(setWorkGroupQueueInDocs({
      herdrClient: noLabelClient, herdrDispatch: core.dispatch,
      boardService: { listMachineStates: () => [] }, store, nowIso: NOW,
    }, { groupId: GROUP_ID, issues: [201, 202] })).rejects.toThrow(/setTerminalLabels/u);
    expect(readRoster(core).issueQueue).toEqual([101]);
  });

  it("updates only orca.ticket when lead terminal is absent from terminal list", async () => {
    const core = await setupQueuedCore([101]);
    const seen: HerdrSetTerminalLabelsParams[] = [];
    const client: HerdrClientPort = {
      ...core.client,
      setTerminalLabels: (params) => {
        seen.push(params);
        return Promise.resolve({
          address: params.terminal, name: null, parent: null, labels: params.labels,
          argv: [], cwd: "/tmp", state: "live", created_ms: 0, title: "", turn: 0, reported: false,
          pid: null, cols: 80, rows: 24, status: null, foreground: null,
        });
      },
    };
    const leadName = await updateLeadIssueLabels({
      herdrClient: client, terminals: [], leadTerminalId: LEAD, nextIssue: 303, machineCtx: EMPTY_CTX,
    });
    expect(leadName).toBeUndefined();
    expect(seen).toEqual([{ terminal: "t1", labels: { "orca.ticket": "303" } }]);
  });

  it("notifies inbox listeners when only the queue tail changes", async () => {
    const core = await setupQueuedCore([101, 102]);
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const close = new AbortController();
    tearDowns.push(() => { close.abort(); store.close(); });
    const publishInboxChanged = vi.fn();
    const client = makeClientWithLabels(core, () => Promise.resolve());
    connectInboxPush({ herdrClient: client, eventBus: { publishInboxChanged }, logger: createNoopLogger() }, close.signal);

    const result = await setWorkGroupQueueInDocs({
      herdrClient: client, herdrDispatch: core.dispatch,
      boardService: { listMachineStates: () => [] }, store, nowIso: NOW,
    }, { groupId: GROUP_ID, issues: [101, 102, 103] });

    expect(result).toMatchObject({ ok: true, output: { groupId: GROUP_ID, issueNumber: 101, issueQueue: [101, 102, 103] } });
    expect(publishInboxChanged.mock.calls).toEqual([[PROJECT_ID, GROUP_ID]]);
  });
});

describe("checkSetWorkGroupQueueAccess", () => {
  const roles: readonly RoleEntry[] = [
    {
      id: "lead", layer: 2, displayName: "Lead", summary: "Leads group", invocation: "cli",
      aiProgram: "claude_code", model: "claude-opus-5-5", toolPolicy: "read_only",
      canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false,
    },
    {
      id: "worker", layer: 2, displayName: "Worker", summary: "Writes code", invocation: "cli",
      aiProgram: "agy", model: "gemini-helium-high", toolPolicy: "worker",
      canSpawnChildren: false, mustDifferVendorFrom: [], escalateQuestionsToParent: false,
    },
  ];
  const makeRole = (role: string, workGroupId: string): WorkGroupRoleIdentity => ({
    kind: "role", role, machineCode: "m1", projectId: PROJECT_ID, workGroupId, issueNumber: 101,
  });

  it("allows liaison and canSpawnChildren roles in same group, denies worker and other group", () => {
    expect(checkSetWorkGroupQueueAccess(makeRole("liaison", `repo:${GROUP_ID}`), GROUP_ID, roles)).toBeNull();
    expect(checkSetWorkGroupQueueAccess(makeRole("lead", GROUP_ID), GROUP_ID, roles)).toBeNull();
    expect(checkSetWorkGroupQueueAccess(makeRole("worker", GROUP_ID), GROUP_ID, roles)?.code).toBe("FORBIDDEN");
    expect(checkSetWorkGroupQueueAccess(makeRole("lead", "wg-999-other1"), GROUP_ID, roles)?.code).toBe("FORBIDDEN");
  });
});
