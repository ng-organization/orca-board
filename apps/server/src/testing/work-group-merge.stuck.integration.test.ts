// 合不进去马上叫负责人，不等满时间（真后台 + 假 herdr-core + 假 gh）。
// 只看外面看得到的：发给负责人终端的话、HTTP 返回、假 gh 收到的参数、herdr-core 里的 oin- / orca-merges 文档。
// 默认等合入的时限很长，这里几秒内发生的叫醒都不是超时带出来的。
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASE_SHA, HEAD_SHA, STALE_SHA, checkRun, type PrStateFixture, type ScriptedReply } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import { toAddress } from "./work-group-core-test-fixture.ts";
import {
  FAILED_CHECKS, HTML_ERROR, PR, adapterFor, createFakeGithub, prState, runMergeCleanups, type FakeGithub,
} from "./work-group-merge-fake-github-test-fixture.ts";
import {
  bootMerge,
  bootMergeGroup,
  expectDoneEntry,
  expectRefused,
  mergeOutput,
  mergeRequest,
  mergeTasks,
  type MergeGroup,
} from "./work-group-merge-test-fixture.ts";
import { LEAD, SETTLE, call, runCleanups, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const NEW_HEAD = STALE_SHA;
const RED = FAILED_CHECKS[0];
type Check = NonNullable<PrStateFixture["checks"]>[number];

/** 开着自动合并、还没进队的 PR。 */
function openPr(fields: Partial<PrStateFixture> = {}): ScriptedReply {
  return prState({ requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", checks: [checkRun("e2e", null)], ...fields });
}
const CONFLICT = openPr({ mergeable: "CONFLICTING" });
const CONFLICT_NEW_HEAD = openPr({ mergeable: "CONFLICTING", headRefOid: NEW_HEAD });
const NOT_COMPUTED = openPr({ mergeable: "UNKNOWN" });

function redCheck(conclusion: string, isRequired: boolean): Check {
  return { __typename: "CheckRun", name: RED.name, status: "COMPLETED", conclusion, detailsUrl: RED.url, isRequired };
}
const REQUIRED_RED = openPr({ rollupState: "FAILURE", checks: [redCheck("FAILURE", true)] });

/** 发给负责人、讲这个 PR 的话。 */
function wakes(h: Harness): readonly string[] {
  return h.core.sendsTo(LEAD).map((send) => send.text).filter((text) => /(?:#|pull\/)42\b/u.test(text));
}

async function expectWakes(h: Harness, count: number, label: string): Promise<void> {
  await vi.waitFor(() => { expect(wakes(h).length, label).toBeGreaterThanOrEqual(count); }, SETTLE);
  expect(wakes(h), label).toHaveLength(count);
}

/** 等后台又读了几次 GitHub（证明它还在盯，也给「不该叫」留出几轮）。 */
async function morePolls(github: FakeGithub, reads = 4): Promise<void> {
  const before = github.graphqlCallCount();
  await vi.waitFor(() => { expect(github.graphqlCallCount(), "后台应继续盯着这个 PR").toBeGreaterThanOrEqual(before + reads); }, SETTLE);
}

/** 送进合并队列、开了自动合并、正在正常地等。 */
async function startWaiting(): Promise<MergeGroup> {
  const group = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
  expect(mergeOutput(await mergeRequest(group.server, group.groupId, { wait: false }), "merge wait:false").status).toBe("waiting");
  await morePolls(group.github, 2);
  expect(wakes(group.h), "正常在等时不叫").toEqual([]);
  return group;
}

describe("等合并时出事，马上叫醒负责人", () => {
  it("标准「有冲突」：只读到一轮冲突就叫醒并写明是冲突；接着一直冲突（中间有算不出）不再叫", async () => {
    const { h, github } = await startWaiting();
    github.replan({ beforeMerge: [CONFLICT, NOT_COMPUTED] });
    await expectWakes(h, 1, "一轮读到冲突就应叫醒负责人");
    expect(wakes(h)[0]).toMatch(/冲突|conflict/iu);

    github.replan({ beforeMerge: [CONFLICT] });
    await morePolls(github, 5);
    expect(wakes(h), "同一个冲突只叫一次").toHaveLength(1);
  });

  it("标准「必过检查红」：只读到一轮红就叫醒，话里有检查名和链接；之后一直红不再叫", async () => {
    const { h, github } = await startWaiting();
    github.replan({ beforeMerge: [REQUIRED_RED, HTML_ERROR] });
    await expectWakes(h, 1, "一轮读到必过检查红就应叫醒负责人");
    expect(wakes(h)[0]).toContain(RED.name);
    expect(wakes(h)[0]).toContain(RED.url);

    github.replan({ beforeMerge: [REQUIRED_RED] });
    await morePolls(github, 5);
    expect(wakes(h), "同一个红检查只叫一次").toHaveLength(1);
  });

  it("标准「再叫」：换了新提交还冲突，再叫一次；好了以后同一提交又冲突，也再叫一次", async () => {
    const { h, github } = await startWaiting();
    github.replan({ beforeMerge: [CONFLICT] });
    await expectWakes(h, 1, "第一次冲突");

    github.replan({ beforeMerge: [CONFLICT_NEW_HEAD] });
    await expectWakes(h, 2, "推了新提交又有冲突应再叫");

    github.replan({ beforeMerge: [openPr({ headRefOid: NEW_HEAD })] });
    await morePolls(github);
    expect(wakes(h), "修好了不叫冲突").toHaveLength(2);

    github.replan({ beforeMerge: [CONFLICT_NEW_HEAD] });
    await expectWakes(h, 3, "好了以后又冲突应再叫");
  });

  // 底线反例：现在就是绿的。
  it("标准「都不叫」：冲突还没算出来、必过检查在重跑或被取消、非必过检查红", async () => {
    const { h, github } = await startWaiting();
    const quiet: readonly (readonly [string, ScriptedReply])[] = [
      ["冲突还没算出来", NOT_COMPUTED],
      ["必过检查在重跑", openPr({ checks: [{ __typename: "CheckRun", name: RED.name, status: "IN_PROGRESS", conclusion: null, detailsUrl: RED.url, isRequired: true }] })],
      ["必过检查被取消", openPr({ rollupState: "FAILURE", checks: [redCheck("CANCELLED", true)] })],
      ["非必过检查红", openPr({ rollupState: "FAILURE", checks: [redCheck("FAILURE", false), checkRun("e2e", null)] })],
    ];
    for (const [label, reply] of quiet) {
      github.replan({ beforeMerge: [reply] });
      await morePolls(github);
      expect.soft(wakes(h), label).toEqual([]);
    }
  });
});

describe("送进队列之前先查分支里有没有合并提交", () => {
  const FIRST = "c".repeat(40);
  const MERGE_COMMIT = "d".repeat(40);
  const WITH_MERGE_COMMIT = [
    { oid: FIRST, parents: [BASE_SHA] },
    { oid: MERGE_COMMIT, parents: [FIRST, "e".repeat(40)] },
    { oid: HEAD_SHA, parents: [MERGE_COMMIT] },
  ];
  const LINEAR = [{ oid: FIRST, parents: [BASE_SHA] }, { oid: HEAD_SHA, parents: [FIRST] }];
  // 仓库设置三种合入方式都开着，实际按哪种合看合并队列。
  const ready = (fields: Partial<PrStateFixture>): ScriptedReply =>
    prState({ requiresMergeQueue: true, rollupState: "SUCCESS", checks: [checkRun("unit", "SUCCESS")], ...fields });

  it("标准「变基仓库带合并提交」：不送，报错里有整理的命令；分支理直以后照送", async () => {
    const rebaseRepo = (commits: typeof LINEAR): ScriptedReply => ready({ queueMergeMethod: "REBASE", commits });
    const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [rebaseRepo(WITH_MERGE_COMMIT)], afterMerge: [PR.inQueue] });

    const refused = await mergeRequest(server, groupId, { wait: false });
    expectRefused(refused, "分支带合并提交");
    expect(refused.text, "报错里应给整理分支的命令").toMatch(/git [^"]*rebase/u);
    expect(github.mergeCalls(), "不送进队列").toEqual([]);
    expect(mergeTasks(h, groupId)).toEqual([]);

    github.replan({ beforeMerge: [rebaseRepo(LINEAR)], afterMerge: [PR.inQueue] });
    expect(mergeOutput(await mergeRequest(server, groupId, { wait: false }), "理直后再送").status).toBe("waiting");
    expect(github.mergeCalls()).toHaveLength(1);
  });

  // 底线反例：现在就是绿的。
  it("标准「允许合并提交的仓库」：分支带合并提交照送", async () => {
    const { github, server, groupId } = await bootMergeGroup({
      beforeMerge: [ready({ queueMergeMethod: "MERGE", commits: WITH_MERGE_COMMIT })], afterMerge: [PR.inQueue],
    });
    expect(mergeOutput(await mergeRequest(server, groupId, { wait: false }), "merge").status).toBe("waiting");
    expect(github.mergeCalls()).toHaveLength(1);
  });
});

describe("重启、解散、负责人不在", () => {
  it("标准「后台重启」：接着盯，叫过的冲突不重复叫，新提交又冲突照叫", async () => {
    const { h, github, server, groupId } = await startWaiting();
    github.replan({ beforeMerge: [CONFLICT] });
    await expectWakes(h, 1, "重启前先叫过一次");
    await morePolls(github, 2);
    await server.stop();

    const second = createFakeGithub({ beforeMerge: [CONFLICT] });
    await bootMerge(h, { adapter: adapterFor(second) });
    await morePolls(second, 5);
    expect(wakes(h), "重启后不重复叫").toHaveLength(1);

    second.replan({ beforeMerge: [CONFLICT_NEW_HEAD] });
    await expectWakes(h, 2, "重启后换了新提交又冲突应再叫");
    expect(second.mergeCalls(), "只接着盯，不重新送").toEqual([]);
    expect(mergeTasks(h, groupId).map((task) => task["status"])).toEqual(["waiting"]);
  });

  // 底线反例：现在就是绿的。
  it("标准「组已解散」：冲突当口解散组，不报错，也不留下等待任务", async () => {
    const { h, github, server, groupId } = await startWaiting();
    github.replan({ beforeMerge: [CONFLICT] });
    await morePolls(github, 1);
    const res = await call(server, "POST", `/work-groups/${groupId}/disband`, { force: true });
    expect(res.status, res.text).toBe(200);
    expect(mergeTasks(h, groupId)).toEqual([]);
  });

  // 底线反例：现在就是绿的。
  it("标准「负责人不在」：往负责人发话失败也不报错，接着盯到合入并记下结果", async () => {
    const { h, github, groupId } = await startWaiting();
    const send = h.core.dispatch.sendToTerminal.bind(h.core.dispatch);
    Object.assign(h.core.dispatch, {
      sendToTerminal: (params: Parameters<typeof send>[0]) => toAddress(params.terminal) === toAddress(LEAD)
        ? Promise.reject(new HerdrRpcError(-32000, "not_found", { kind: "not_found" }))
        : send(params),
    });
    await h.core.remove(LEAD);

    github.replan({ beforeMerge: [CONFLICT] });
    await morePolls(github);
    github.replan({ beforeMerge: [PR.merged] });
    await expectDoneEntry(h, groupId);
    expect(github.mergeCalls(), "不因为叫不到人就重新送").toHaveLength(1);
  });
});
