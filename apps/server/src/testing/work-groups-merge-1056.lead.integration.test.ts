// #1056 验收测试（#1007 子单 3）标准 3：负责人重起后合入等待仍在、结果照常送到。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - 合入等待归后台（WorkGroupService）管，不挂在发起调用的 HTTP 连接上：wait: true 的请求中途断开，等待照常继续。
// - 已入队 / 已开自动合并的等待任务持久化在主控机 herdr-core 的共享文档 orca-merges
//   （contract 导出 WORK_GROUPS_MERGES_DOC_NAME = "orca-merges"），任务对象至少带 groupId、prNumber、status（"waiting"）。
// - 后台重启后从 orca-merges 恢复 status === "waiting" 的任务继续轮询（不重新 gh pr merge）。
// - 终态写进 oin-<groupId> 后，按当时 owg-<groupId>.leadTerminalId 叫醒负责人（负责人换了终端也送到新终端）。
// - StartServerOptions 新增可选 githubMergeAdapter 与 mergePollIntervalMs（见 work-groups-merge-1056-test-fixture.ts）。
// 负责人换人 = 新终端上线、旧负责人终端退出、owg-<groupId>.leadTerminalId 改成新终端；重启 = 停掉后台、换空数据目录再起，
// herdr-core 沿用同一份。重启后的后台用另一个假 GitHub（只有它会回终态），证明结果是新后台恢复轮询得到的。
import * as contract from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { LEAD, SETTLE, createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  MERGES_DOC,
  NEW_LEAD,
  PR,
  adapterFor,
  bootMerge,
  createFakeGithub,
  detachableMerge,
  expectDoneEntry,
  expectStuckEntry,
  expectWaitingTask,
  handOverLead,
  mergeOutput,
  mergeRequest,
  runMergeCleanups,
} from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

it("标准3：发起合入的 HTTP 连接中途断开（负责人终端被杀）、负责人换成新终端后，后台照常轮询，合入后写 done 并叫醒新负责人", async () => {
  const h = await createHarness();
  const github = createFakeGithub({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue] });
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);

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

it("标准3：wait: false 入队后等待任务写进 orca-merges；后台重启并换负责人后从 orca-merges 恢复轮询，被踢出时写 stuck 并叫醒新负责人", async () => {
  expect(Reflect.get(contract, "WORK_GROUPS_MERGES_DOC_NAME"), "contract 导出合入等待文档名").toBe(MERGES_DOC);
  const h = await createHarness();
  const first = createFakeGithub({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
  const firstServer = await bootMerge(h, { adapter: adapterFor(first) });
  const { groupId } = await startGroup(firstServer);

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
