// 合入消息写进收件箱：清旧条目时不动文档里别的字段，也不动没读过的。
import {
  ORCHESTRATION_MERGE_DEFAULTS, WORK_GROUP_INBOX_READ_RETENTION as RETENTION, WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema, workGroupInboxDocName, type WorkGroupMergeTaskRecord,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { deliverMergeTerminalReport, recordMergeObservation } from "./work-group-merge-doc.ts";
import { GROUP_ID, NOW, queuedGroup } from "./work-group-report-test-fixture.ts";

const INBOX = workGroupInboxDocName(GROUP_ID);

afterEach(() => { vi.useRealTimers(); });

it("写一条合入消息：清掉最早的已读，文档里别的字段原样留着", async () => {
  const rig = await queuedGroup();
  const old = [...Array(RETENTION + 2).keys()].map((i) => ({
    id: `t5#${String(i + 1)}`, seq: i + 1, time: NOW, from: "m1:t5", role: "worker", kind: "done", summary: `done ${String(i + 1)}`, links: [], read: i > 0,
  }));
  rig.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries: old, clearedSeqs: { "box2/t9": 7 } });

  const board = createMemoryBoard(rig.client);
  await deliverMergeTerminalReport({
    herdrClient: rig.client, herdrDispatch: rig.dispatch, boardService: board.boardService, store: board.store, logger: createNoopLogger(),
    githubMergeAdapter: { inspectPullRequestMergeState: () => Promise.reject(new Error("unused")), executePullRequestMerge: () => Promise.reject(new Error("unused")) },
    mergeConfig: ORCHESTRATION_MERGE_DEFAULTS, now: () => new Date(NOW), onReportAdvanced: () => undefined,
  }, {
    roundKey: "merge:round", groupId: GROUP_ID, prNumber: 42, repoSlug: "acme/widgets", prUrl: "https://github.com/acme/widgets/pull/42",
    headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "rebase", status: "merged", failedChecks: [],
  });
  await board.close();

  expect(rig.core.readDoc(INBOX).value).toEqual({
    groupId: GROUP_ID, clearedSeqs: { "box2/t9": 7, t5: 2 },
    entries: [old[0], ...old.slice(2), expect.objectContaining({ from: "orca:merge", kind: "done", read: false })],
  });
});

it("通知写进了收件箱、任务没存上：下一轮换了别的问题照样报，同一个问题不重复", async () => {
  const rig = await queuedGroup();
  const task: WorkGroupMergeTaskRecord = {
    id: "merge:round", groupId: GROUP_ID, projectId: "repo:0123456789abcdef", remote: "github.com/acme/widgets", repoSlug: "acme/widgets",
    prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", headCommit: "a".repeat(40), method: "merge_queue",
    enqueuedAt: NOW, deadlineAt: NOW, status: "waiting", failedChecks: [],
    alerts: { headCommit: "a".repeat(40), sequence: 1, conflict: false, redChecks: [] },
  };
  rig.core.writeDocDirect(WORK_GROUPS_MERGES_DOC_NAME, { tasks: [task] });
  const board = createMemoryBoard(rig.client);
  const deps = {
    herdrClient: rig.client, herdrDispatch: rig.dispatch, boardService: board.boardService, store: board.store, logger: createNoopLogger(),
    githubMergeAdapter: { inspectPullRequestMergeState: () => Promise.reject(new Error("unused")), executePullRequestMerge: () => Promise.reject(new Error("unused")) },
    mergeConfig: ORCHESTRATION_MERGE_DEFAULTS, now: () => new Date(NOW), onReportAdvanced: () => undefined,
  };
  const red = { name: "unit", conclusion: "FAILURE", outcome: "red", required: true } as const;
  const inspected: Parameters<typeof recordMergeObservation>[2] = {
    ok: true, remote: task.remote, repoSlug: task.repoSlug, prNumber: 42, url: task.prUrl, state: "OPEN", headRefOid: task.headCommit,
    baseRefName: "main", requiresMergeQueue: true, isInMergeQueue: false, mergeQueueEntry: null, autoMergeRequest: null,
    repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true }, autoMergeAllowed: true,
    rollupState: "FAILURE", rollupMissing: false, failedChecks: [], mergeable: "CONFLICTING", checkResults: [], checksTruncated: false,
    queueMergeMethod: null, hasMergeCommit: false,
  };
  // changed: false = 任务没存上，序号停在原地。
  const report = (conflict: boolean, checks: readonly (typeof red)[]): Promise<void> =>
    recordMergeObservation(deps, { task, changed: false, stuck: true, fresh: { conflict, checks } }, inspected);
  await report(true, []);
  await report(true, []);
  await report(false, [red]);
  await board.close();

  expect(WorkGroupInboxDocSchema.parse(rig.core.readDoc(INBOX).value).entries).toHaveLength(2);
});
