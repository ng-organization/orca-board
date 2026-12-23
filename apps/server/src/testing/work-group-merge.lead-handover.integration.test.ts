// 合入等待归后台管，不挂在发起请求的连接上：连接断开、后台重启、负责人换终端，结果都照常送到当前负责人。
// 负责人换人 = 新终端上线、旧负责人终端退出、owg-<groupId>.leadTerminalId 改成新终端；重启 = 停掉后台、换空数据目录再起，
// herdr-core 沿用同一份。重启后的后台用另一个假 GitHub（只有它会回终态），证明结果是新后台恢复轮询得到的。
import { WORK_GROUPS_MERGES_DOC_NAME } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { LEAD, SETTLE, runCleanups } from "./work-groups-805-test-fixture.ts";
import { PR, adapterFor, createFakeGithub, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import {
  MERGES_DOC,
  NEW_LEAD,
  bootMerge,
  bootMergeGroup,
  detachableMerge,
  expectDoneEntry,
  expectStuckEntry,
  expectWaitingTask,
  handOverLead,
  mergeOutput,
  mergeRequest,
} from "./work-group-merge-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

it("发起合入的 HTTP 连接中途断开（负责人终端被杀）、负责人换成新终端后，后台照常轮询，合入后写 done 并叫醒新负责人", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue] });

  const request = detachableMerge(server, groupId);
  await expectWaitingTask(h, groupId);
  request.cut();
  await request.settled;
  await handOverLead(h, groupId, LEAD, NEW_LEAD);
  const polledBefore = github.graphqlCallCount();
  await vi.waitFor(() => {
    expect(github.graphqlCallCount(), "连接断开后后台应继续轮询").toBeGreaterThan(polledBefore);
  }, SETTLE);

  github.replan({ beforeMerge: [PR.merged] });
  await expectDoneEntry(h, groupId);
  await vi.waitFor(() => {
    expect(h.core.sendsTo(NEW_LEAD).length, "结果应叫醒当前（新）负责人终端").toBeGreaterThanOrEqual(1);
  }, SETTLE);
  expect(github.mergeCalls(), "只入队一次").toHaveLength(1);
});

it("wait: false 入队后等待任务写进 orca-merges；后台重启并换负责人后从 orca-merges 恢复轮询，被踢出时写 stuck 并叫醒新负责人", async () => {
  expect(WORK_GROUPS_MERGES_DOC_NAME, "contract 导出合入等待文档名").toBe(MERGES_DOC);
  const { h, github: first, server: firstServer, groupId } = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });

  const out = mergeOutput(await mergeRequest(firstServer, groupId, { wait: false }), "workGroups.merge wait:false");
  expect(out.status).toBe("waiting");
  expect(first.mergeCalls()).toHaveLength(1);
  expect(first.mergeCalls()[0] ?? []).toContain("--auto");
  await expectWaitingTask(h, groupId);
  await firstServer.stop();

  await handOverLead(h, groupId, LEAD, NEW_LEAD);
  const second = createFakeGithub({ beforeMerge: [PR.ejected] });
  await bootMerge(h, { adapter: adapterFor(second) });
  await expectStuckEntry(h, groupId);
  expect(second.graphqlCallCount(), "重启后的后台应从 orca-merges 恢复轮询").toBeGreaterThanOrEqual(1);
  expect(second.mergeCalls(), "恢复后只轮询，不重新入队").toEqual([]);
  await vi.waitFor(() => {
    expect(h.core.sendsTo(NEW_LEAD).length, "结果应叫醒当前（新）负责人终端").toBeGreaterThanOrEqual(1);
  }, SETTLE);
});
