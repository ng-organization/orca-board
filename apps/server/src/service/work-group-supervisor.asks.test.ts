// 验收测试：#1342 巡检只提醒还没人答的「要你定」（接口口径第 8 节）。从「等全部组」的正式入口看提醒，对接的终端看推送；不起后台。
import { afterEach, expect, it } from "vitest";
import {
  DISPATCH, GROUP_A, LEAD, OWNER, askEntry, runAsksCleanups, startAsksRig, type AsksRig,
} from "../testing/work-group-asks-test-fixture.ts";

afterEach(runAsksCleanups);

/** 等一轮巡检，返回里面提到的上报（按 summary）。 */
async function reportNotices(rig: AsksRig): Promise<readonly string[]> {
  const result = await rig.workGroups().waitAllWorkGroups(OWNER.identity, { timeoutSeconds: 0.05, includeMainAhead: false });
  if (!result.ok) throw new Error(`巡检报错：${JSON.stringify(result)}`);
  return result.output.notices.filter((notice) => notice.kind === "report").map((notice) => notice.summary);
}

it("答过的、被新问法顶掉的不提醒，哪怕还标着没读；没答的照提醒，别的上报不受影响", async () => {
  const rig = await startAsksRig();
  const answer = { at: rig.nowIso, by: { kind: "owner", terminalId: null }, text: "先不迁", via: "sent", deliveredTo: "m1:t5" };
  rig.putInbox(GROUP_A, [
    askEntry("t5#1", { summary: "答过的", answer }), askEntry("t5#2", { summary: "顶掉的", supersededBy: "t5#3" }),
    askEntry("t5#3", { summary: "新问法" }, { version: 2 }), askEntry("t5#4", { summary: "卡住了", kind: "stuck" }, null),
    askEntry("t6#1", { summary: "旧条目" }, null),
  ]);
  expect(await reportNotices(rig)).toEqual(["新问法", "卡住了", "旧条目"]);
  const pushed = rig.textsTo("t8").join("\n");
  for (const gone of ["答过的", "顶掉的"]) expect(pushed).not.toContain(gone);
});

it("答完、后台重启：不再提醒；没答的重启后还在", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t5#1", { summary: "第一件" }), askEntry("t5#2", { summary: "第二件" })]);
  expect(await reportNotices(rig)).toEqual(["第一件", "第二件"]);
  expect(await rig.answer(LEAD, { entryId: "t5#1", text: "选 A" })).toMatchObject({ ok: true });
  rig.restartWorkGroups();
  expect(await reportNotices(rig)).toEqual(["第二件"]);
  expect(rig.entry("t5#2").answer).toBeUndefined();
  expect(rig.inbox(DISPATCH)).toEqual([]);
});
