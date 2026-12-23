// 验收测试：#1342 一次读全部收件箱（补充一第 4 节），给总览用。work-group-asks-read.ts 运行时读取：没写时跑不过，但能过类型检查与 lint。
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  DISPATCH, GROUP_A, GROUP_B, PROJECT, askEntry, callExport, rosterDoc, runAsksCleanups, startAsksRig, type AsksRig,
} from "../testing/work-group-asks-test-fixture.ts";

afterEach(runAsksCleanups);

const ReadSchema = z.strictObject({
  inboxes: z.array(z.strictObject({
    groupId: z.string(), projectId: z.string().nullable(), roster: z.looseObject({ groupId: z.string() }).nullable(),
    entries: z.array(z.looseObject({ id: z.string() })),
  })),
  unreadable: z.array(z.strictObject({ groupId: z.string().nullable(), doc: z.enum(["index", "roster", "inbox"]) })),
});

/** 读一遍；`broken` 里的文档一读就出错。结果按组排好，方便比。 */
async function readAll(rig: AsksRig, broken: readonly string[] = []) {
  const herdrClient: HerdrClientPort = {
    ...rig.core.client,
    getDoc: (params) => (broken.includes(params.name) ? Promise.reject(new Error("core gone")) : Promise.resolve({ name: params.name, ...rig.core.readDoc(params.name) })),
  };
  const result = await callExport("../service/work-group-asks-read.ts", "readAllInboxes", [{ ...rig.serviceDeps(), herdrClient }]);
  const { inboxes, unreadable } = ReadSchema.parse(await result);
  return {
    unreadable,
    inboxes: new Map(inboxes.map((inbox) => [inbox.groupId, {
      projectId: inbox.projectId, roster: inbox.roster?.groupId ?? null, ids: inbox.entries.map((entry) => entry.id),
    }])),
  };
}

async function filledRig(): Promise<AsksRig> {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t5#1"), askEntry("t1#1")]);
  rig.putInbox(DISPATCH, [askEntry("t9#1")]);
  return rig;
}
const FILLED_A = { projectId: PROJECT, roster: GROUP_A, ids: ["t5#1", "t1#1"] };
const FILLED_DISPATCH = { projectId: null, roster: null, ids: ["t9#1"] };

it("没解散的各组加调度的都在，带项目和花名册；没有内容的是空的，不算读不出来", async () => {
  const rig = await filledRig();
  const { inboxes, unreadable } = await readAll(rig);
  expect(unreadable).toEqual([]);
  expect(Object.fromEntries(inboxes)).toEqual({
    [GROUP_A]: FILLED_A, [GROUP_B]: { projectId: PROJECT, roster: GROUP_B, ids: [] }, [DISPATCH]: FILLED_DISPATCH,
  });
});

it("收件箱文档本来就没有：给空的；组已经解散（花名册没了）：不出现；两种都不算读不出来", async () => {
  const rig = await filledRig();
  rig.core.docs.delete(`oin-${DISPATCH}`);
  rig.core.docs.delete(`oin-${GROUP_A}`);
  rig.core.docs.delete(`owg-${GROUP_B}`);
  const { inboxes, unreadable } = await readAll(rig);
  expect(unreadable).toEqual([]);
  expect(Object.fromEntries(inboxes)).toEqual({ [GROUP_A]: { ...FILLED_A, ids: [] }, [DISPATCH]: { ...FILLED_DISPATCH, ids: [] } });
});

it.each<readonly [string, string, { readonly groupId: string; readonly doc: string }]>([
  ["乙组收件箱读出错", `oin-${GROUP_B}`, { groupId: GROUP_B, doc: "inbox" }],
  ["乙组花名册读出错，收件箱也不给", `owg-${GROUP_B}`, { groupId: GROUP_B, doc: "roster" }],
  ["调度的读出错", `oin-${DISPATCH}`, { groupId: DISPATCH, doc: "inbox" }],
])("%s：只列进 unreadable，别的照给，不抛错", async (label, docName, expected) => {
  const { inboxes, unreadable } = await readAll(await filledRig(), [docName]);
  expect(unreadable, label).toEqual([expected]);
  expect(inboxes.has(expected.groupId)).toBe(false);
  expect(inboxes.get(GROUP_A)).toEqual(FILLED_A);
  expect(inboxes.size).toBe(2);
});

it("格式不对跟读出错一样单列；组的名单读不出来时，靠终端标签认得出的组照给", async () => {
  const rig = await filledRig();
  rig.core.writeDocDirect(`oin-${GROUP_B}`, { groupId: GROUP_B, entries: "坏的" });
  rig.core.writeDocDirect("owg-index", { groups: "坏的" });
  const { inboxes, unreadable } = await readAll(rig);
  expect(unreadable).toHaveLength(2);
  expect(unreadable).toEqual(expect.arrayContaining([{ groupId: null, doc: "index" }, { groupId: GROUP_B, doc: "inbox" }]));
  expect(inboxes.get(GROUP_A)).toEqual(FILLED_A);
  expect(inboxes.get(DISPATCH)).toEqual(FILLED_DISPATCH);
});

it("花名册一起给出来：单子做完了没记答复的，看得出来", async () => {
  const rig = await filledRig();
  rig.core.writeDocDirect(`owg-${GROUP_A}`, rosterDoc(GROUP_A, { completedIssues: [1342] }));
  const raw = await callExport("../service/work-group-asks-read.ts", "readAllInboxes", [rig.serviceDeps()]);
  const inbox = ReadSchema.parse(await raw).inboxes.find((item) => item.groupId === GROUP_A);
  expect(inbox?.roster).toMatchObject({ completedIssues: [1342] });
});
