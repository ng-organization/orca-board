// 「等合入」那份账：每种写法只改自己名下的字段；任务不在了、状态变了、读完以后又送过，写的人会被告知。
import { WORK_GROUPS_MERGES_DOC_NAME, type WorkGroupMergeTaskRecord } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { readMergesDoc, recordSentMerge, removeMergeTasks, updateMergeTask } from "./work-group-merge-ledger.ts";
import { GROUP_ID, NOW, queuedGroup } from "./work-group-report-test-fixture.ts";

afterEach(() => { vi.useRealTimers(); });

const TASK: WorkGroupMergeTaskRecord = {
  id: "merge:first", groupId: GROUP_ID, projectId: "repo:0123456789abcdef", remote: "github.com/acme/widgets", repoSlug: "acme/widgets",
  prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", headCommit: "a".repeat(40), method: "merge_queue",
  enqueuedAt: NOW, deadlineAt: NOW, status: "waiting", failedChecks: [], seenInQueue: true,
};
const EJECTED = { status: "ejected", prUrl: TASK.prUrl, headCommit: TASK.headCommit, failedChecks: [] } as const;

async function book(...tasks: WorkGroupMergeTaskRecord[]) {
  const rig = await queuedGroup();
  rig.core.writeDocDirect(WORK_GROUPS_MERGES_DOC_NAME, { tasks });
  const deps = { herdrClient: rig.client, herdrDispatch: rig.dispatch };
  return { deps, read: () => readMergesDoc(rig.client) };
}

it("盯合并那一轮只改自己看到的几样：别人后来写的备注、提交号都不盖回去", async () => {
  const stored = { ...TASK, moveNote: "moved just now" };
  const { deps, read } = await book(stored);
  const seen = { ...TASK, moveNote: "an old note", headCommit: "b".repeat(40), enqueuedAt: "2020-01-01T00:00:00.000Z", absentRounds: 1, seenInQueue: false };
  await updateMergeTask(deps, TASK.id, { kind: "observed", seen });
  expect((await read()).tasks).toEqual([{ ...stored, absentRounds: 1 }]);
});

it("任务不在了、状态变了，告诉写的人，账不动", async () => {
  const done: WorkGroupMergeTaskRecord = { ...TASK, status: "merged" };
  const { deps, read } = await book(done);
  expect(await updateMergeTask(deps, "merge:gone", { kind: "move_note", moveNote: "x" })).toEqual({ kind: "missing" });
  for (const change of [
    { kind: "observed", seen: { ...TASK, absentRounds: 1 } },
    { kind: "move_note", moveNote: "x" },
    { kind: "finished", update: EJECTED },
  ] as const) {
    expect(await updateMergeTask(deps, TASK.id, change), change.kind).toEqual({ kind: "status_changed", task: done });
  }
  expect((await read()).tasks).toEqual([done]);
});

it("看完队列以后又送过：这一眼判不了它离队；按送过以后的账判才算数", async () => {
  const { deps, read } = await book(TASK);
  await recordSentMerge(deps, { ...TASK, id: "merge:again" });
  expect((await updateMergeTask(deps, TASK.id, { kind: "finished", update: EJECTED, unlessSentSince: 0 })).kind).toBe("sent_since");
  expect((await read()).tasks.map((task) => task.status)).toEqual(["waiting"]);
  const revision = (await read()).moveRevision ?? 0;
  expect((await updateMergeTask(deps, TASK.id, { kind: "finished", update: EJECTED, unlessSentSince: revision })).kind).toBe("written");
});

it("送完接着等原来那条时，之前的备注和离队轮数清掉；换了提交就换一条，原来那条报出来好停掉", async () => {
  const { deps, read } = await book({ ...TASK, moveNote: "send it again", absentRounds: 1 });
  const same = await recordSentMerge(deps, { ...TASK, id: "merge:again" });
  expect(same).toEqual({ task: { ...TASK, absentRounds: 0 }, dropped: [] });
  const other = await recordSentMerge(deps, { ...TASK, id: "merge:other", headCommit: "b".repeat(40) });
  expect([other.task.id, other.dropped]).toEqual(["merge:other", [TASK.id]]);
  expect((await read()).tasks.map((task) => task.id)).toEqual(["merge:other"]);
  expect(await removeMergeTasks(deps, GROUP_ID, 42)).toEqual(["merge:other"]);
  expect((await read()).tasks).toEqual([]);
});
