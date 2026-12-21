// #1124 验收测试（负责人等合并队列）：AC-3 第 1 条。
// 共享文档里先放好工作组名册（owg-index、owg-<组号>）与 orca-merges 里 3 小时前入队的等待任务，
// 后台起来后从 orca-merges 恢复跟踪；假 GitHub（#1056 夹具的假 gh + #1018 真适配器）回「在合并队列第 3 位」，
// 之后改回「已合入」。负责人 3 小时没动静，若不排除等合并就会被判 stalled。
import { afterEach, expect, it, vi } from "vitest";
import {
  HEAD_SHA, MERGE_PR, MERGE_PR_URL, MERGE_REMOTE, MERGE_REPO_SLUG, graphqlReply, type ScriptedReply,
} from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { PR, adapterFor, createFakeGithub, runMergeCleanups } from "../testing/work-groups-merge-1056-test-fixture.ts";
import {
  GROUP, MIN, NOW, REPO_PROJECT_ID, SceneCore, agentOf, bootScene, iso, leadTerminal, plantGroup, stopScenes, waitingKindOf,
} from "./board-activity-1124-test-fixture.ts";

afterEach(async () => {
  await stopScenes();
  await runMergeCleanups();
});

const SETTLE = { timeout: 2_000, interval: 25 } as const;
const ENQUEUED_AT = iso(NOW - 180 * MIN);

const WAITING_TASK = {
  id: `merge:${GROUP}#${String(MERGE_PR)}`, groupId: GROUP, projectId: REPO_PROJECT_ID, remote: MERGE_REMOTE,
  repoSlug: MERGE_REPO_SLUG, prNumber: MERGE_PR, prUrl: MERGE_PR_URL, headCommit: HEAD_SHA, method: "merge_queue",
  enqueuedAt: ENQUEUED_AT, deadlineAt: iso(NOW + 20 * 60 * MIN), status: "waiting", failedChecks: [],
} as const;

/** GitHub 回包：PR 在合并队列里排第 `position` 位（GitHub GraphQL 原字段 mergeQueueEntry.position）。 */
function queuedAt(position: number): ScriptedReply {
  const reply = graphqlReply({ requiresMergeQueue: true, isInMergeQueue: true, rollupState: "SUCCESS" });
  return { ...reply, stdout: (reply.stdout ?? "").replace('"position":1', `"position":${String(position)}`) };
}

it("#1124 AC-3 工作组有 3 小时前入队、排第 3 位的合并任务时，负责人 waitingOn 为 merge_queue 且 anomaly 为空；合并终结后不再是 merge_queue", async () => {
  const github = createFakeGithub({ beforeMerge: [queuedAt(3)] });
  const core = new SceneCore([leadTerminal()]);
  const board = await bootScene(core, {
    githubMergeAdapter: adapterFor(github),
    beforeStart: (version) => { plantGroup(core, version, [], [WAITING_TASK]); },
  });
  await vi.waitFor(() => {
    expect(github.graphqlCallCount(), "merge watcher should poll GitHub for the recovered task").toBeGreaterThanOrEqual(1);
    expect(agentOf(board, "t1")["waitingOn"]).toEqual({ kind: "merge_queue", prNumber: MERGE_PR, position: 3, since: ENQUEUED_AT });
  }, SETTLE);
  const waitingLead = agentOf(board, "t1");
  expect(waitingLead.status).toBe("working");
  expect(waitingLead["anomaly"] ?? null).toBeNull();

  github.replan({ beforeMerge: [PR.merged] });
  await vi.waitFor(() => {
    expect(JSON.stringify(core.base.readDoc("orca-merges").value)).toContain('"merged"');
    expect(waitingKindOf(agentOf(board, "t1"))).not.toBe("merge_queue");
  }, SETTLE);
});
