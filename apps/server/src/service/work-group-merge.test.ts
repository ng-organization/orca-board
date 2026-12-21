import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema,
  WorkGroupMergesDocSchema,
  workGroupInboxDocName,
  type Identity,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import type {
  ExecutePullRequestMergeResult,
  InspectPullRequestMergeStateResult,
} from "../adapters/github-merge-rules.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupService } from "./work-group-service.ts";

const PROJECT_ID = "repo:0123456789abcdef";
const REMOTE = "github.com/acme/widgets";
const PR_URL = "https://github.com/acme/widgets/pull/42";
const HEAD_SHA = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
const OWNER: Identity = { kind: "owner" };

const tearDowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

function snapshot(overrides: Partial<Extract<InspectPullRequestMergeStateResult, { readonly ok: true }>> = {}): InspectPullRequestMergeStateResult {
  return {
    ok: true,
    remote: REMOTE,
    repoSlug: "acme/widgets",
    prNumber: 42,
    url: PR_URL,
    state: "OPEN",
    headRefOid: HEAD_SHA,
    baseRefName: "main",
    requiresMergeQueue: true,
    isInMergeQueue: false,
    mergeQueueEntry: null,
    autoMergeRequest: null,
    repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true },
    autoMergeAllowed: true,
    rollupState: "SUCCESS",
    rollupMissing: false,
    failedChecks: [],
    ...overrides,
  };
}

async function setupService(opts: {
  readonly remote?: string | null;
  readonly inspect: () => Promise<InspectPullRequestMergeStateResult>;
  readonly execute: () => Promise<ExecutePullRequestMergeResult>;
  readonly now?: () => Date;
  readonly mergePollIntervalMs?: number;
}) {
  const loaded = await loadOrchestrationConfig();
  const core = new FakeWorkGroupCore("/tmp/work-group-merge-unit");
  await core.addTerminal("m1:t1");
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 });
  const projectResolver: ProjectResolverPort = {
    resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
    lookupRemoteRepo: () => Promise.resolve(opts.remote === undefined ? REMOTE : opts.remote),
    clearCache: () => undefined,
  };
  const boardService = createBoardService({
    herdrClient: core.client, projectResolver, store, eventBus, logger,
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const githubMergeAdapter: GithubMergeAdapter = {
    inspectPullRequestMergeState: () => opts.inspect(),
    executePullRequestMerge: () => opts.execute(),
  };
  const service = createWorkGroupService({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService, store,
    configVersion: loaded.version, roles: loaded.roles, projectResolver, githubMergeAdapter,
    mergePollIntervalMs: opts.mergePollIntervalMs ?? 5, logger,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  tearDowns.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  const started = await service.startWorkGroup(OWNER, { projectId: PROJECT_ID, issueNumber: 1056, leadTerminalId: "m1:t1" });
  if (!started.ok) throw new Error("startWorkGroup failed");
  return { core, service, groupId: started.output.groupId, roles: loaded.roles };
}

it("forbids non-spawner role from calling mergeWorkGroup while allowing same-group spawner role", async () => {
  let execCalls = 0;
  const { service, groupId, roles } = await setupService({
    inspect: () => Promise.resolve(snapshot({ state: "MERGED" })),
    execute: () => { execCalls += 1; return Promise.resolve({ ok: true, outcome: "merged", message: "ok" }); },
  });
  const spawnerRole = roles.find((r) => r.canSpawnChildren)?.id ?? "group_lead";
  const workerRole = roles.find((r) => !r.canSpawnChildren)?.id ?? "worker";
  const workerId: Identity = { kind: "role", role: workerRole, machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${groupId}`, issueNumber: 1056 };
  const leadId: Identity = { kind: "role", role: spawnerRole, machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${groupId}`, issueNumber: 1056 };
  const denied = await service.mergeWorkGroup(workerId, { groupId, pr: 42, wait: true });
  expect(denied).toEqual({ ok: false, code: "FORBIDDEN", identity: "role", procedure: "workGroups.merge" });
  const allowed = await service.mergeWorkGroup(leadId, { groupId, pr: 42, wait: true });
  expect(allowed.ok).toBe(true);
  expect(execCalls).toBe(0);
});

it("rejects non-GitHub project remotes with INVALID_INPUT", async () => {
  const { service, groupId } = await setupService({
    remote: "https://gitlab.example.test/acme/widgets.git",
    inspect: () => Promise.resolve(snapshot()),
    execute: () => Promise.resolve({ ok: true, outcome: "queued", message: "ok" }),
  });
  const res = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: true });
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "groupId" });
});

it("reuses existing waiting task without calling executePullRequestMerge twice, and disband removes group tasks", async () => {
  let execCalls = 0;
  const { core, service, groupId } = await setupService({
    inspect: () => Promise.resolve(snapshot({ isInMergeQueue: execCalls > 0 })),
    execute: () => { execCalls += 1; return Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" }); },
    mergePollIntervalMs: 5_000,
  });
  const first = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: false });
  const second = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: false });
  expect(first.ok && first.output.status).toBe("waiting");
  expect(second.ok && second.output.status).toBe("waiting");
  expect(execCalls).toBe(1);
  const beforeDisband = WorkGroupMergesDocSchema.parse(core.readDoc(WORK_GROUPS_MERGES_DOC_NAME).value);
  expect(beforeDisband.tasks).toHaveLength(1);
  await service.disbandWorkGroup(OWNER, { groupId, force: false });
  const afterDisband = WorkGroupMergesDocSchema.parse(core.readDoc(WORK_GROUPS_MERGES_DOC_NAME).value);
  expect(afterDisband.tasks).toHaveLength(0);
});

it("handles already CLOSED PR immediately and writes stuck inbox entry without leaving waiting task", async () => {
  const { core, service, groupId } = await setupService({
    inspect: () => Promise.resolve(snapshot({ state: "CLOSED", failedChecks: [{ name: "lint", conclusion: "FAILURE", url: "https://ci.example.test/1" }] })),
    execute: () => Promise.resolve({ ok: true, outcome: "queued", message: "should not run" }),
  });
  const res = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: true });
  expect(res.ok && res.output.status).toBe("closed");
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(groupId)).value);
  expect(inbox.entries.some((entry) => entry.kind === "stuck" && entry.summary.includes("lint"))).toBe(true);
  expect(core.readDoc(WORK_GROUPS_MERGES_DOC_NAME).value).toBeNull();
});

it("marks waiting task as timed_out when deadline passes and writes stuck inbox entry", async () => {
  let currentMs = Date.parse("2026-12-20T00:00:00.000Z");
  let inspectCount = 0;
  const { core, service, groupId } = await setupService({
    now: () => new Date(currentMs),
    mergePollIntervalMs: 5,
    inspect: () => {
      inspectCount += 1;
      if (inspectCount >= 2) currentMs += 5 * 60_000;
      return Promise.resolve(snapshot({ isInMergeQueue: inspectCount >= 2 }));
    },
    execute: () => Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" }),
  });
  const res = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, waitMinutes: 1, wait: true });
  expect(res.ok && res.output.status).toBe("timed_out");
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(groupId)).value);
  expect(inbox.entries.some((entry) => entry.kind === "stuck" && entry.summary.includes("timed out"))).toBe(true);
});
