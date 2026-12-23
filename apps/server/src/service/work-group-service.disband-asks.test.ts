// 验收测试：#1342 组解散时还有没答的「要你定」：先拦住（补充一第 3 节），没记答复的也拦（补充六）。从解散的正式入口进，看终端、文档动没动；不起后台。
import { afterEach, expect, it } from "vitest";
import {
  GROUP_A, ISSUE_A, LEAD, OWNER, PROJECT, QUESTION, askEntry, runAsksCleanups, startAsksRig, type AsksRig,
} from "../testing/work-group-asks-test-fixture.ts";

afterEach(runAsksCleanups);

const UNRECORDED = "no answer was recorded";

const disband = (rig: AsksRig, force = false) => rig.workGroups().disbandWorkGroup(OWNER.identity, { groupId: GROUP_A, force });

/** 有一个组员、一件在等合并的任务，解散动没动手一看就知道。 */
async function busyRig(): Promise<AsksRig> {
  const rig = await startAsksRig();
  rig.putRoster(GROUP_A, { members: [{ terminalId: "m1:t5", address: "t5", role: "worker", deliveredReportSeq: 1 }] });
  rig.core.writeDocDirect("orca-merges", { tasks: [{
    id: `merge:${GROUP_A}#42`, groupId: GROUP_A, projectId: PROJECT, remote: "github.com/acme/widgets", repoSlug: "acme/widgets", prNumber: 42,
    prUrl: "https://github.com/acme/widgets/pull/42", headCommit: "a".repeat(40), method: "squash", enqueuedAt: rig.nowIso,
    deadlineAt: "2026-12-21T08:00:00.000Z", status: "waiting", failedChecks: [],
  }] });
  return rig;
}

function expectUntouched(rig: AsksRig, before: ReadonlyMap<string, unknown>): void {
  expect([rig.core.kills, rig.core.removes]).toEqual([[], []]);
  expect(new Map(rig.core.docs)).toEqual(before);
}

it("负责人报的还没答：拦下，说清是哪几件、问的什么、两条出路；什么都还没动，--force 也不绕过；答完就能解散", async () => {
  const rig = await busyRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), askEntry("t1#2", {}, { question: "买不买域名" }), askEntry("t5#1", {}, { question: "组员问的" })]);
  const before = new Map(rig.core.docs);

  for (const force of [false, true]) {
    const refused = await disband(rig, force);
    expect(refused, `force=${String(force)}`).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const message = !refused.ok && refused.code === "INVALID_INPUT" ? refused.message : "";
    for (const part of ["t1#1", QUESTION, "t1#2", "买不买域名", "--received"]) expect(message).toContain(part);
    expect(message, "组员报给负责人的不拦").not.toContain("组员问的");
    expect(message, "单子还没做完，不算没记").not.toContain(UNRECORDED);
    expectUntouched(rig, before);
  }

  expect(await rig.answer(OWNER, { entryId: "t1#1", text: "先不迁" })).toMatchObject({ ok: true });
  expect(await disband(rig), "还剩一件").toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(await rig.answer(OWNER, { entryId: "t1#2", text: "不买" })).toMatchObject({ ok: true });
  expect(await disband(rig)).toMatchObject({ ok: true, output: { disbanded: true } });
});

it("负责人报的单子做完了、没记答复：也拦下，写明没记；用 --received 补记一句就能解散", async () => {
  const rig = await busyRig();
  rig.putRoster(GROUP_A, { completedIssues: [ISSUE_A] });
  rig.putInbox(GROUP_A, [askEntry("t1#1")]);
  const before = new Map(rig.core.docs);

  for (const force of [false, true]) {
    const refused = await disband(rig, force);
    expect(refused, `force=${String(force)}`).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const message = !refused.ok && refused.code === "INVALID_INPUT" ? refused.message : "";
    for (const part of ["t1#1", UNRECORDED]) expect(message).toContain(part);
    expectUntouched(rig, before);
  }

  expect(await rig.answer(LEAD, { entryId: "t1#1", text: "当面说过了", received: true })).toMatchObject({ ok: true });
  expect(await disband(rig)).toMatchObject({ ok: true, output: { disbanded: true } });
});

it.each(["t1", "m1:t1"])("负责人的角色名不叫 lead、只剩标签补来的占位（报的人写作 %s）：也拦下；同名角色的组员报的不拦", async (from) => {
  const rig = await busyRig();
  const placeholder = { recoveredFromLabel: true, role: "lead-small" };
  rig.putInbox(GROUP_A, [askEntry("t1#1", { ...placeholder, from }, null), askEntry("t5#1", { ...placeholder, summary: "组员问的" }, null)]);
  const refused = await disband(rig, true);
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(JSON.stringify(refused)).toContain("t1#1");
  expect(JSON.stringify(refused)).not.toContain("组员问的");

  expect(await rig.answer(OWNER, { entryId: "t1#1", text: "先不迁" })).toMatchObject({ ok: true });
  expect(await disband(rig)).toMatchObject({ ok: true, output: { disbanded: true } });
});

it("只剩组员报的、升级前留下的：照常解散", async () => {
  const rig = await startAsksRig();
  rig.putRoster(GROUP_A, { completedIssues: [ISSUE_A] });
  rig.putInbox(GROUP_A, [askEntry("t1#1", {}, null), askEntry("t5#1"), askEntry("t5#2", {}, { issueNumber: 7 })]);
  expect(await disband(rig)).toMatchObject({ ok: true, output: { disbanded: true } });
});

it.each([["收件箱", `oin-${GROUP_A}`], ["花名册", `owg-${GROUP_A}`]])("%s读不出来：报 BACKEND_UNAVAILABLE，不解散，不当成没有", async (label, docName) => {
  const rig = await busyRig();
  rig.core.writeDocDirect(docName, { groupId: GROUP_A, entries: "坏的" });
  const before = new Map(rig.core.docs);
  expect(await disband(rig, true), label).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  expectUntouched(rig, before);
});

it("守护：花名册本来就没有的，照旧返回 disbanded: false", async () => {
  const rig = await startAsksRig();
  rig.core.docs.delete(`owg-${GROUP_A}`);
  expect(await disband(rig)).toMatchObject({ ok: true, output: { disbanded: false } });
});
