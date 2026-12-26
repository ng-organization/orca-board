import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema,
  WorkGroupMergesDocSchema,
  workGroupInboxDocName,
  type Identity,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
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
    mergeable: "MERGEABLE",
    checkResults: [],
    checksTruncated: false,
    queueMergeMethod: null,
    hasMergeCommit: false,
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
  const started = await service.startWorkGroup(OWNER, { projectId: PROJECT_ID, issueNumber: 123, leadTerminalId: "m1:t1" });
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
  const workerId: Identity = { kind: "role", role: workerRole, machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${groupId}`, issueNumber: 123 };
  const leadId: Identity = { kind: "role", role: spawnerRole, machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${groupId}`, issueNumber: 123 };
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

it("writes conflict status unavailable into the timeout report when GitHub never computed it", async () => {
  let currentMs = Date.parse("2026-12-20T00:00:00.000Z");
  let inspectCount = 0;
  const { core, service, groupId } = await setupService({
    now: () => new Date(currentMs),
    mergePollIntervalMs: 5,
    inspect: () => {
      inspectCount += 1;
      // Well past the retry setting before the deadline is crossed.
      if (inspectCount === 12) currentMs += 5 * 60_000;
      return Promise.resolve(snapshot({ isInMergeQueue: true, mergeable: "UNKNOWN" }));
    },
    execute: () => Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" }),
  });
  const res = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, waitMinutes: 1, wait: true });
  expect(res.ok && res.output).toMatchObject({ status: "timed_out", conflictStatusUnavailable: true });
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(groupId)).value);
  expect(inbox.entries.map((entry) => entry.summary).join()).toContain("conflict status unavailable");
});

it("delivers a fresh inbox entry and wakes lead when the same PR and headCommit are re-enqueued after a prior terminal outcome", async () => {
  let phase: "round1_queue" | "round1_ejected" | "round2_queue" | "round2_ejected" = "round1_queue";
  let execCalls = 0;
  const fixedNow = new Date("2026-12-20T00:00:00.000Z");
  const { core, service, groupId } = await setupService({
    now: () => fixedNow,
    mergePollIntervalMs: 5,
    inspect: () => {
      if (phase === "round1_queue") return Promise.resolve(snapshot({ isInMergeQueue: false }));
      if (phase === "round1_ejected") {
        return Promise.resolve(snapshot({ isInMergeQueue: false, failedChecks: [{ name: "ci-r1", conclusion: "FAILURE", url: "https://ci.example.test/r1" }] }));
      }
      if (phase === "round2_queue") return Promise.resolve(snapshot({ isInMergeQueue: false }));
      return Promise.resolve(snapshot({ isInMergeQueue: false, failedChecks: [{ name: "ci-r2", conclusion: "FAILURE", url: "https://ci.example.test/r2" }] }));
    },
    execute: () => {
      execCalls += 1;
      phase = execCalls === 1 ? "round1_ejected" : "round2_ejected";
      return Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" });
    },
  });

  const round1 = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: true });
  expect(round1.ok && round1.output.status).toBe("ejected");
  expect(core.sendsTo("m1:t1")).toHaveLength(1);

  phase = "round2_queue";
  const round2 = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: true });
  expect(round2.ok && round2.output.status).toBe("ejected");
  expect(execCalls).toBe(2);
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(groupId)).value);
  expect(inbox.entries).toHaveLength(2);
  expect(inbox.entries.map((entry) => entry.seq)).toEqual([1, 2]);
  expect(inbox.entries[1]?.summary).toContain("ci-r2");
  expect(core.sendsTo("m1:t1")).toHaveLength(2);
});

it("does not resurrect oin-<groupId> when a group is disbanded while a merge poll is in flight", async () => {
  let inspectCount = 0;
  const pollGate = Promise.withResolvers<undefined>();
  const pollStarted = Promise.withResolvers<undefined>();
  const { core, service, groupId } = await setupService({
    mergePollIntervalMs: 5,
    inspect: async () => {
      inspectCount += 1;
      if (inspectCount === 1) return snapshot();
      pollStarted.resolve(undefined);
      await pollGate.promise;
      return snapshot({ state: "MERGED" });
    },
    execute: () => Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" }),
  });

  const enqueued = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: false });
  expect(enqueued.ok && enqueued.output.status).toBe("waiting");
  await pollStarted.promise;
  await service.disbandWorkGroup(OWNER, { groupId, force: false });
  expect(core.readDoc(workGroupInboxDocName(groupId)).value).toBeNull();

  let claimReads = 0;
  const client = core.client;
  const origGetDoc = client.getDoc !== undefined ? (params: { readonly name: string }) => client.getDoc?.(params) : undefined;
  if (origGetDoc !== undefined) {
    const readOriginal = core.readDoc.bind(core);
    core.client.getDoc = (params) => {
      if (params.name === WORK_GROUPS_MERGES_DOC_NAME) claimReads += 1;
      return Promise.resolve(readOriginal(params.name));
    };
  }
  pollGate.resolve(undefined);
  await vi.waitFor(() => { expect(claimReads).toBeGreaterThanOrEqual(1); });
  expect(core.readDoc(workGroupInboxDocName(groupId)).value).toBeNull();
  expect(core.sendsTo("m1:t1")).toHaveLength(0);
});

it("does not reuse a stale waiting task when PR headCommit has changed", async () => {
  const newHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  let liveHead = HEAD_SHA;
  let execCalls = 0;
  const { core, service, groupId } = await setupService({
    mergePollIntervalMs: 5_000,
    inspect: () => Promise.resolve(snapshot({ headRefOid: liveHead, isInMergeQueue: false })),
    execute: () => {
      execCalls += 1;
      return Promise.resolve({ ok: true, outcome: "queued", headRefOid: liveHead, usedMergeQueue: true, message: "queued" });
    },
  });

  const first = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: false });
  expect(first.ok && first.output.headCommit).toBe(HEAD_SHA);
  expect(execCalls).toBe(1);

  liveHead = newHead;
  const second = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, headCommit: newHead, wait: false });
  expect(second.ok && second.output.headCommit).toBe(newHead);
  expect(execCalls).toBe(2);
  const mergesDoc = WorkGroupMergesDocSchema.parse(core.readDoc(WORK_GROUPS_MERGES_DOC_NAME).value);
  expect(mergesDoc.tasks).toHaveLength(1);
  expect(mergesDoc.tasks[0]?.headCommit).toBe(newHead);
});

it("retries recording the waiting task once after a transient write failure and reports persistent failure clearly", async () => {
  let failLeft = 1;
  const { core, service, groupId } = await setupService({
    mergePollIntervalMs: 5,
    inspect: () => Promise.resolve(snapshot({ isInMergeQueue: false })),
    execute: () => Promise.resolve({ ok: true, outcome: "queued", headRefOid: HEAD_SHA, usedMergeQueue: true, message: "queued" }),
  });
  const original = core.dispatch.setDoc?.bind(core.dispatch);
  if (original === undefined) throw new Error("fake core has no setDoc");
  let attempts = 0;
  core.dispatch.setDoc = async (params) => {
    if (params.name === WORK_GROUPS_MERGES_DOC_NAME) {
      attempts += 1;
      if (failLeft > 0) {
        failLeft -= 1;
        throw new Error("disk full");
      }
    }
    return original(params);
  };
  const recovered = await service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: false });
  expect(recovered.ok && recovered.output.status).toBe("waiting");
  expect(attempts).toBe(2);

  attempts = 0;
  failLeft = 100;
  const failed = await service.mergeWorkGroup(OWNER, { groupId, pr: 43, wait: false });
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(failed).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  const message = !failed.ok && "message" in failed ? failed.message : "";
  expect(message).toContain("already in the merge queue");
  expect(message).toContain("not being watched");
});
