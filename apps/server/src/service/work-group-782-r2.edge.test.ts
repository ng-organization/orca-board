import {
  AiProgramEntrySchema,
  ProjectIdSchema,
  RoleEntrySchema,
  WorkGroupDocGroupIdSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type AiProgramEntry,
  type RoleEntry,
  type RoleIdentity,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import { evaluateSpawnVendorRules } from "./work-group-spawn-vendor.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";

const PROJECT_ID = ProjectIdSchema.parse("repo:abcdef0123456789");
const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-782-r2edge");
const tearDowns: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

function makeRole(overrides: Partial<RoleEntry> & Pick<RoleEntry, "id" | "toolPolicy" | "aiProgram" | "model">): RoleEntry {
  return RoleEntrySchema.parse({
    layer: 1,
    displayName: overrides.id,
    summary: `test role ${overrides.id}`,
    invocation: "cli",
    canSpawnChildren: false,
    escalateQuestionsToParent: false,
    mustDifferVendorFrom: [],
    ...overrides,
  });
}

function makeProgram(id: string, vendorMap: Record<string, string>): AiProgramEntry {
  return AiProgramEntrySchema.parse({
    id,
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:agy",
    modelVendorRules: vendorMap,
  });
}

async function setupHarness(currentRoles: readonly RoleEntry[]) {
  const core = new FakeWorkGroupCore("/tmp/work-782-r2");
  await core.addTerminal("m1:t1");
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient: core.client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger,
    activityThrottleMs: 10,
    crashedAgentRetentionHours: 1,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const service = createWorkGroupService({
    herdrClient: core.client,
    herdrDispatch: core.dispatch,
    boardService,
    store,
    configVersion: "v2",
    roles: currentRoles,
    aiPrograms: [],
    workflow: [],
    logger,
  });
  tearDowns.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  return { core, boardService, store, service };
}

it("checks vendor_differs_from_worker using toolPolicy === 'worker' instead of hardcoding role id 'worker'", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-782-vendor");
  const agy = makeProgram("agy", { "gemini-": "google", "claude-": "anthropic" });
  const customWorker = makeRole({ id: "builder", toolPolicy: "worker", aiProgram: "agy", model: "gemini-helium-high" });
  const reviewerGoogle = makeRole({ id: "reviewer", toolPolicy: "read_only", aiProgram: "agy", model: "gemini-4-neon-high" });
  const reviewerClaude = makeRole({ id: "reviewer", toolPolicy: "read_only", aiProgram: "agy", model: "claude-sonnet-4-6" });
  const roles = [customWorker, reviewerGoogle];
  const node: WorkflowNode = {
    id: "review", order: 1, ownerRole: "reviewer", inputs: [], outputs: [], handoffTo: [], checks: ["vendor_differs_from_worker"],
  };
  const roster: WorkGroupRosterDoc = {
    groupId: GROUP_ID,
    projectId: PROJECT_ID,
    issueNumber: 782,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId: "m1:t1",
    configVersion: "1".repeat(64),
    createdAt: "2026-12-19T00:00:00.000Z",
    members: [{ terminalId: "m1:t2", address: "t2", role: "builder", deliveredReportSeq: 0, aiProgram: "agy", model: "gemini-helium-high" }],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  const { boardService, store } = await setupHarness(roles);
  const machineCtx = buildMachineLookupFromViews({
    boardService, store, machines: await core.client.listMachines(), nowIso: "2026-12-19T00:00:00.000Z",
  });
  const baseParams = {
    herdrClient: core.client,
    hcMachineName: "m1",
    primaryProgram: agy,
    primaryModelCheck: { ok: true, verified: true, models: new Set(["gemini-helium-high", "gemini-4-neon-high", "claude-sonnet-4-6"]) } as const,
    mergedRoster: roster,
    terminals: [],
    roles,
    aiPrograms: [agy],
    machineCtx,
    workflowNode: node,
  };
  const refused = await evaluateSpawnVendorRules({ ...baseParams, role: reviewerGoogle });
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "workflowNode" });
  expect(JSON.stringify(refused)).toContain("vendor_differs_from_worker");
  expect(JSON.stringify(refused)).toContain("builder");

  const allowed = await evaluateSpawnVendorRules({ ...baseParams, role: reviewerClaude });
  expect(allowed).toMatchObject({ ok: true, degradedToSameVendor: false });
  core.detach();
});

it("disband enforces the group's pinned roles rather than the reloaded config roles", async () => {
  const pinnedRoles = [
    makeRole({ id: "lead", toolPolicy: "read_only", aiProgram: "agy", model: "gemini-4-neon-high", canSpawnChildren: true }),
    makeRole({ id: "observer", toolPolicy: "read_only", aiProgram: "agy", model: "gemini-helium-low", canSpawnChildren: false }),
  ];
  // Reloaded config flipped both permissions relative to pinnedRoles.
  const reloadedRoles = [
    makeRole({ id: "lead", toolPolicy: "read_only", aiProgram: "agy", model: "gemini-4-neon-high", canSpawnChildren: false }),
    makeRole({ id: "observer", toolPolicy: "read_only", aiProgram: "agy", model: "gemini-helium-low", canSpawnChildren: true }),
  ];
  const { core, service } = await setupHarness(reloadedRoles);
  const roster = WorkGroupRosterDocSchema.parse({
    groupId: GROUP_ID,
    projectId: PROJECT_ID,
    issueNumber: 782,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId: "m1:t1",
    configVersion: "1".repeat(64),
    createdAt: "2026-12-19T00:00:00.000Z",
    members: [],
    worktrees: [],
    pinnedTables: { roles: pinnedRoles, aiPrograms: [], workflow: [] },
  });
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), roster);
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });

  const observerIdentity: RoleIdentity = {
    kind: "role", role: "observer", machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${GROUP_ID}`, issueNumber: 782,
  };
  const deniedObserver = await service.disbandWorkGroup(observerIdentity, { groupId: GROUP_ID, force: false });
  expect(deniedObserver).toMatchObject({ ok: false, code: "FORBIDDEN", procedure: "workGroups.disband" });

  const leadIdentity: RoleIdentity = {
    kind: "role", role: "lead", machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${GROUP_ID}`, issueNumber: 782,
  };
  const allowedLead = await service.disbandWorkGroup(leadIdentity, { groupId: GROUP_ID, force: false });
  expect(allowedLead).toMatchObject({ ok: true, output: { groupId: GROUP_ID, disbanded: true } });
});
