// 负责人报「做完」时，终端标签和正式请求谁先到、同时到、重发、换到一半重启，队列都只换一次，收件箱里最后是正式那句。
import { afterEach, describe, expect, it } from "vitest";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { LEAD, addMember, okJson, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { leadDone, leadLabels, queueState } from "./work-groups-queue-1098-test-fixture.ts";
import {
  FORMAL_SUMMARY, changesQueue, entriesOf, expectAdvancedOnce, expectHeld, expectNotAdvanced, labelArrives, onceInInbox,
  putsInInbox, reportFirstDone, reportLabels, restartBackend, startTwoIssueGroup, type QueuedGroup, type WriteMatcher,
} from "./work-groups-queue-label-order-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m1:t5";
const PLACEHOLDER = '"recoveredFromLabel":true';
const LINK = "https://example.com/org/repo/pull/1";

describe("先后到", () => {
  it("标签先到、请求后到：换到第二张，占位换成正式那句", async () => {
    const group = await startTwoIssueGroup();
    await labelArrives(group, LEAD, "done", 1);
    const res = await reportFirstDone(group);
    expect(res.status, res.text).toBe(200);
    await expectAdvancedOnce(group);
  });

  it("最后一张也一样：标签先到、请求后到，队列换空，占位换成正式那句", async () => {
    const group = await startTwoIssueGroup();
    okJson(await reportFirstDone(group), "lead done #101");
    await labelArrives(group, LEAD, "done", 2);
    okJson(await leadDone(group.server, group.groupId, 2, "完成 #102", 102), "lead done #102");
    await group.ports.settle();
    expect(queueState(group.qh, group.groupId)).toMatchObject({ issueQueue: [], completedIssues: [101, 102] });
    const entries = entriesOf(group, 2);
    expect(entries).toMatchObject([{ kind: "done", summary: "完成 #102" }]);
    expect(entries[0]?.["recoveredFromLabel"]).not.toBe(true);
  });

  it("标签先到、同一次上报再发两遍：第二遍只算重复，不再换单", async () => {
    const group = await startTwoIssueGroup();
    await labelArrives(group, LEAD, "done", 1);
    okJson(await reportFirstDone(group), "lead done #101");
    const again = okJson(await reportFirstDone(group), "lead done #101 again");
    expect(again).toMatchObject({ deduplicated: true });
    await expectAdvancedOnce(group);
  });

  it("【守住现状】请求先到、标签后到，再重发一遍：只换一次", async () => {
    const group = await startTwoIssueGroup();
    okJson(await reportFirstDone(group), "lead done #101");
    await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
    await group.ports.settle();
    expect(okJson(await reportFirstDone(group), "lead done #101 again")).toMatchObject({ deduplicated: true });
    await expectAdvancedOnce(group);
  });
});

type HoldPoint = (group: QueuedGroup) => WriteMatcher;
const BEFORE_ADVANCE: HoldPoint = (g) => changesQueue(g.qh, g.groupId);
const BEFORE_FORMAL: HoldPoint = (g) => putsInInbox(g.groupId, FORMAL_SUMMARY);
const AFTER_FORMAL: HoldPoint = (g) => onceInInbox(g.qh, g.groupId, FORMAL_SUMMARY);

describe("同时在途", () => {
  // 守住现状：请求卡在正式那句进收件箱前、后，以及标签卡住的两种，修之前就是对的；卡在换单那次写入的修之前不换单。
  it.each([
    { at: "换单那次写入", point: BEFORE_ADVANCE },
    { at: "正式那句进收件箱那次写入", point: BEFORE_FORMAL },
    { at: "正式那句进收件箱后的下一次写入", point: AFTER_FORMAL },
  ])("请求卡在$at，标签这时插进来走完：只换一次", async ({ point }) => {
    const group = await startTwoIssueGroup();
    const hold = group.ports.holdNext(point(group));
    const response = reportFirstDone(group);
    await expectHeld(hold.reached, response);
    await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
    await group.ports.settle();
    hold.release();
    const res = await response;
    expect(res.status, res.text).toBe(200);
    await expectAdvancedOnce(group);
  });

  it.each<{ readonly at: string; readonly point: HoldPoint }>([
    { at: "占位进收件箱那次写入", point: (g) => putsInInbox(g.groupId, PLACEHOLDER) },
    { at: "占位进收件箱后的下一次写入", point: (g) => onceInInbox(g.qh, g.groupId, PLACEHOLDER) },
  ])("标签卡在$at，请求这时插进来：只换一次", async ({ point }) => {
    const group = await startTwoIssueGroup();
    const hold = group.ports.holdNext(point(group));
    await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
    await group.ports.settle();
    // 后台要是按组排队处理，请求会等标签那边先走完，所以只等它走不动为止，不要求先答复。
    const response = reportFirstDone(group);
    await Promise.race([response, group.ports.idleAfterNextCall()]);
    hold.release();
    const res = await response;
    expect(res.status, res.text).toBe(200);
    await expectAdvancedOnce(group);
  });

  it("标签先到后，同一次上报的两个请求同时在途：只换一次", async () => {
    const group = await startTwoIssueGroup();
    await labelArrives(group, LEAD, "done", 1);
    const hold = group.ports.holdNext(BEFORE_ADVANCE(group));
    const first = reportFirstDone(group);
    await expectHeld(hold.reached, first);
    const second = reportFirstDone(group);
    await Promise.race([second, group.ports.idleAfterNextCall()]);
    hold.release();
    const answers = await Promise.all([first, second]);
    expect(answers.map((res) => res.status), JSON.stringify(answers)).toEqual([200, 200]);
    await expectAdvancedOnce(group);
  });
});

const BREAKPOINTS: readonly { readonly at: string; readonly when: "before" | "after"; readonly point: HoldPoint }[] = [
  { at: "还没换单", when: "before", point: BEFORE_ADVANCE },
  { at: "已换单、正式那句还没进收件箱", when: "before", point: BEFORE_FORMAL },
  { at: "正式那句已进、还没叫负责人接着做", when: "before", point: AFTER_FORMAL },
  { at: "已叫负责人接着做、还没收尾", when: "after", point: () => (write) => write.kind === "send" },
];

describe("换到一半后台重启，再重发", () => {
  // 守住现状：「重启时才看到标签」里断在已叫负责人之后的那种，修之前就是对的；其余修之前都不对。
  async function dieRestartResend(group: QueuedGroup, breakpoint: (typeof BREAKPOINTS)[number]): Promise<{ readonly revived: QueuedGroup; readonly resent: ApiResult }> {
    group.ports.killAt(breakpoint.when, breakpoint.point(group));
    const cut = await reportFirstDone(group);
    expect(group.ports.killed, `请求应当走到断点，却先返回了 HTTP ${String(cut.status)} ${cut.text}`).toBe(true);
    const revived = await restartBackend(group);
    return { revived, resent: await reportFirstDone(revived) };
  }

  it.each(BREAKPOINTS)("占位先进，断在$at：只换一次", async (breakpoint) => {
    const group = await startTwoIssueGroup();
    await labelArrives(group, LEAD, "done", 1);
    const { revived, resent } = await dieRestartResend(group, breakpoint);
    expect(resent.status, resent.text).toBe(200);
    await expectAdvancedOnce(revived);
  });

  it.each(BREAKPOINTS)("标签贴上了但后台重启时才看到，断在$at：只换一次", async (breakpoint) => {
    const group = await startTwoIssueGroup();
    group.qh.core.detach();
    await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
    const { revived, resent } = await dieRestartResend(group, breakpoint);
    expect(resent.status, resent.text).toBe(200);
    await expectAdvancedOnce(revived);
  });
});

describe("【守住现状】不该换单的照旧不换", () => {
  it("只有标签、请求一直没来：留占位，重启后也不自己换单", async () => {
    const group = await startTwoIssueGroup();
    await labelArrives(group, LEAD, "done", 1);
    const revived = await restartBackend(group);
    expect(entriesOf(revived, 1)).toMatchObject([{ kind: "done", recoveredFromLabel: true }]);
    expectNotAdvanced(revived);
    expect((await leadLabels(group.qh))["orca.ticket"]).toBe("101");
  });

  it.each([
    { who: "负责人报「卡住」", from: LEAD, kind: "stuck", said: "正式-卡住", payload: { kind: "stuck", where: "正式-卡住", tried: "重跑过", needs: "要授权" } },
    { who: "负责人报「要定」", from: LEAD, kind: "decide", said: "正式-要定", payload: { kind: "decide", question: "正式-要定", options: ["甲", "乙"], recommendation: "甲", reason: "省事" } },
    { who: "组员报「做完」", from: MEMBER, kind: "done", said: "正式-做完", payload: { kind: "done", summary: "正式-做完", links: [LINK], evidence: "checks green" } },
  ] as const)("$who，标签先到：不换单，正式那句照旧替换占位", async ({ from, kind, said, payload }) => {
    const group = await startTwoIssueGroup();
    await addMember(group.qh, MEMBER, group.groupId);
    await labelArrives(group, from, kind, 1);
    okJson(await report(group.server, group.groupId, from, 1, payload), "正式上报");
    await group.ports.settle();
    const entries = entriesOf(group, 1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.["summary"]).toContain(said);
    expect(entries[0]?.["recoveredFromLabel"]).not.toBe(true);
    expectNotAdvanced(group);
  });
});
