// 验收测试：#1342 判断「要你定」还等不等人（接口口径第 1 节，补充一第 2、3 节）。都是纯函数，不碰文档和终端。
// - isAwaitingAnswer：有没有人答过，巡检和清旧的用它；describeAsk：给人看的状态，总览和解散前的检查用它。
// - findAsksBlockingDisband(entries, roster) 返回拦住解散的那几条。
// 清旧的走现有的 pruneInboxEntries。work-group-asks.ts 运行时读取：没写时跑不过，但能过类型检查与 lint。
import { WORK_GROUP_INBOX_READ_RETENTION, type WorkGroupInboxEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { pruneInboxEntries } from "./work-group-inbox.ts";

const ASKS = "./work-group-asks.ts";
const ISSUE = 1342;
const ROSTER = {
  groupId: "wg-1342-abc123", projectId: "repo:0123456789abcdef", issueNumber: ISSUE, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
  configVersion: "a".repeat(64), createdAt: "2026-12-20T06:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
};
const FINISHED = { ...ROSTER, completedIssues: [ISSUE] };
const ASK = {
  question: "要不要现在迁移？", options: ["现在迁", "先不迁"], recommendation: "先不迁", reason: "没有回滚窗口",
  optionEffects: [null, null], version: 1, since: "2026-12-20T07:00:00.000Z", fromLead: true, issueNumber: ISSUE, projectId: ROSTER.projectId,
};
const ANSWER = { at: "2026-12-20T08:00:00.000Z", by: { kind: "owner", terminalId: null }, text: "先不迁", via: "sent", deliveredTo: "m1:t1" };

type Fields = Readonly<Record<string, unknown>>;

/** 一条收件箱条目；默认是负责人报的、还没人答的「要你定」。 */
function item(seq: number, fields: Fields = {}): WorkGroupInboxEntry & Fields {
  return {
    id: `t1#${String(seq)}`, seq, time: "2026-12-20T07:00:00.000Z", from: "t1", role: "lead", kind: "decide",
    summary: "要不要现在迁移？", links: [], read: false, ask: ASK, ...fields,
  };
}
const withoutAsk = (seq: number, fields: Fields = {}): WorkGroupInboxEntry => item(seq, { ask: undefined, ...fields });

async function callAsks(name: string, ...args: readonly unknown[]): Promise<unknown> {
  const loaded: unknown = await import(ASKS);
  const fn: unknown = Reflect.get(Object(loaded), name);
  if (typeof fn !== "function") throw new Error(`${ASKS} 没有导出函数 ${name}`);
  const result: unknown = Reflect.apply(fn, undefined, args);
  return result;
}
const awaiting = (entry: unknown): Promise<unknown> => callAsks("isAwaitingAnswer", entry);
const describeAsk = (entry: unknown, roster: unknown = ROSTER): Promise<unknown> => callAsks("describeAsk", entry, roster);

it("isAwaitingAnswer：没答、没被顶掉就算没答，跟 read 和单子做没做完无关", async () => {
  expect(await awaiting(item(1))).toBe(true);
  expect(await awaiting(item(1, { read: true })), "标成已读不等于答过").toBe(true);
  expect(await awaiting(withoutAsk(1)), "旧条目也没人答过").toBe(true);
  expect(await awaiting(item(1, { answer: ANSWER }))).toBe(false);
  expect(await awaiting(item(1, { supersededBy: "t1#2" }))).toBe(false);
});

it.each<readonly [string, string, unknown, unknown]>([
  ["刚报上来", "waiting", item(1), ROSTER],
  ["标成已读了", "waiting", item(1, { read: true }), ROSTER],
  ["调度的收件箱没有花名册", "waiting", item(1, { ask: { ...ASK, issueNumber: null } }), null],
  ["只从标签补来", "waiting", withoutAsk(1, { recoveredFromLabel: true }), ROSTER],
  ["只从标签补来、单子做完了（认不出是哪张单）", "waiting", withoutAsk(1, { recoveredFromLabel: true }), FINISHED],
  ["别的单做完了", "waiting", item(1), { ...ROSTER, completedIssues: [7] }],
  ["答过", "answered", item(1, { answer: ANSWER }), ROSTER],
  ["答过以后单子做完了", "answered", item(1, { answer: ANSWER }), FINISHED],
  ["旧条目答过", "answered", withoutAsk(1, { answer: ANSWER }), ROSTER],
  ["被新问法顶掉", "superseded", item(1, { supersededBy: "t1#2" }), ROSTER],
  ["又有答复又被顶掉，先看顶掉", "superseded", item(1, { supersededBy: "t1#2", answer: ANSWER }), FINISHED],
  ["单子做完了还没人答：没记答复，不能写成已答", "unrecorded", item(1), FINISHED],
  ["升级前留下的旧条目", "unrecorded", withoutAsk(1), ROSTER],
])("describeAsk：%s → %s", async (label, expected, entry, roster) => {
  expect(await describeAsk(entry, roster), label).toBe(expected);
});

it("不是 decide 的：describeAsk 返回 null，isAwaitingAnswer 不算在等", async () => {
  for (const kind of ["done", "stuck"]) {
    expect(await describeAsk(withoutAsk(1, { kind })), kind).toBeNull();
    expect(await awaiting(withoutAsk(1, { kind })), kind).not.toBe(true);
  }
});

it("拦住解散的：负责人报的，还在等人的和没记答复的；组员报的、答过的、顶掉的、升级前留下的都不拦", async () => {
  const blocking = [
    item(1),
    item(2, { read: true }),
    withoutAsk(3, { recoveredFromLabel: true }),
    item(4, { role: "worker" }),
    item(11, { ask: { ...ASK, issueNumber: 7 } }),
  ];
  const passing = [
    item(5, { ask: { ...ASK, fromLead: false }, role: "worker" }),
    withoutAsk(6, { recoveredFromLabel: true, role: "worker", from: "t5" }),
    item(7, { answer: ANSWER }),
    item(8, { supersededBy: "t1#9" }),
    withoutAsk(9),
    withoutAsk(10, { kind: "stuck" }),
    item(12, { ask: { ...ASK, issueNumber: 7, fromLead: false }, role: "worker" }),
    item(13, { ask: { ...ASK, issueNumber: 7 }, answer: ANSWER }),
  ];
  const found = await callAsks("findAsksBlockingDisband", [...passing, ...blocking], { ...ROSTER, completedIssues: [7] });
  const ids = z.array(z.looseObject({ id: z.string() })).parse(found).map((entry) => entry.id);
  expect(ids).toEqual(blocking.map((entry) => entry.id));
});

it("清旧的：没答的「要你定」一条不少，也不占已读 50 条的名额；答过的、顶掉的照旧清", () => {
  const max = WORK_GROUP_INBOX_READ_RETENTION;
  const read = (seq: number, fields: Fields = {}): WorkGroupInboxEntry => item(seq, { read: true, ...fields });
  const unanswered = [read(1), withoutAsk(2, { read: true }), withoutAsk(3, { read: true, recoveredFromLabel: true })];
  const oldest = [read(4, { answer: ANSWER }), read(5, { supersededBy: "t1#1" })];
  const done = [...new Array<null>(max).keys()].map((i) => withoutAsk(100 + i, { kind: "done", read: true }));

  const kept = pruneInboxEntries([...unanswered, ...oldest, ...done]).map((entry) => entry.id);

  expect(kept).toEqual([...unanswered, ...done].map((entry) => entry.id));
});
