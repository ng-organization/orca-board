// 验收测试：#1351 流水账四个接口收什么、拒什么，和看板事件里那一句长什么样。只查数据结构，不起后台。
// 接口写在小文件 journal.part.ts 里，照 #1326 的口径从包入口的 contractParts 取，不直接引；没有时跑不过，但能过类型检查与 lint。
import { expect, it } from "vitest";
import { z } from "zod";
import { readRecordProperty } from "../api-definition/procedure.ts";
import * as contractExports from "../index.ts";

const PART_KEY = "work-groups/journal";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NOTE = { kind: "mistake", issue: 101, note: "忘了跑类型检查", requestId: "7b1f3c52-6d0e-4a7b-9c35-0f2f8f0a1b2c" };
const VERDICT = { ...NOTE, kind: "review_rejected", commit: COMMIT };
const LIST_BY_ISSUE = { projectId: "repo:0123456789abcdef", issue: 101 };
const LIST_BY_TIME = { from: "2026-12-19T08:00:00.000Z", to: "2026-12-20T08:00:00.000Z" };

type JournalProcedure = "note" | "listByIssue" | "listByTime" | "listOpen";

function accepts(name: JournalProcedure, input: unknown): boolean {
  const path = ["contractParts", PART_KEY, "contract", "journal", name, "~orpc", "inputSchema"];
  const schema = path.reduce<unknown>((owner, key) => (key === "contractParts" ? Reflect.get(contractExports, key) : readRecordProperty(owner, key)), undefined);
  if (!(schema instanceof z.ZodType)) throw new Error(`contractParts["${PART_KEY}"] 里没有接口 journal.${name} 的入参`);
  return schema.safeParse(input).success;
}

it.each([
  { label: "返工原因", input: { ...NOTE, kind: "rework_reason" } },
  { label: "出错", input: NOTE },
  { label: "写明组", input: { ...NOTE, groupId: "wg-101-abc123" } },
  { label: "说明正好 500 字", input: { ...NOTE, note: "字".repeat(500) } },
  { label: "审查打回，带审查的终端和提交", input: { ...VERDICT, reviewTerminalId: "m2:t_9" } },
  { label: "审查过，没写终端", input: { ...VERDICT, kind: "review_passed" } },
  { label: "验收过，明写没有提交", input: { ...VERDICT, kind: "judge_passed", commit: "none" } },
  { label: "验收打回", input: { ...VERDICT, kind: "judge_rejected" } },
])("journal.note 收：$label", ({ input }) => {
  expect(accepts("note", input)).toBe(true);
});

it.each([
  { label: "没有这种类型", input: { ...NOTE, kind: "mistakes" } },
  { label: "只有程序能记的「合入」", input: { ...NOTE, kind: "merged" } },
  { label: "只有程序能记的「往上报」", input: { ...NOTE, kind: "reported" } },
  { label: "说明为空", input: { ...NOTE, note: "" } },
  { label: "说明只有空白", input: { ...NOTE, note: " \n　" } },
  { label: "说明 501 字", input: { ...NOTE, note: "字".repeat(501) } },
  { label: "带发生时间", input: { ...NOTE, occurredAt: LIST_BY_TIME.to } },
  { label: "带记下时间", input: { ...NOTE, recordedAt: LIST_BY_TIME.to } },
  { label: "自己写角色", input: { ...NOTE, role: "lead" } },
  { label: "没带请求编号", input: { ...NOTE, requestId: undefined } },
  { label: "请求编号不是 UUID", input: { ...NOTE, requestId: "again" } },
  { label: "单号不是正整数", input: { ...NOTE, issue: 0 } },
  { label: "结论没带提交", input: { ...VERDICT, commit: undefined } },
  { label: "短提交号", input: { ...VERDICT, commit: COMMIT.slice(0, 8) } },
  { label: "大写提交号", input: { ...VERDICT, commit: COMMIT.toUpperCase() } },
  { label: "审查的终端带机器名", input: { ...VERDICT, reviewTerminalId: "nas-box/t_9" } },
  { label: "不是结论却带提交", input: { ...NOTE, commit: COMMIT } },
])("journal.note 当场拒绝：$label", ({ input }) => {
  expect(accepts("note", NOTE), "同样的入参不带毛病时是收的").toBe(true);
  expect(accepts("note", input)).toBe(false);
});

it("三个查询：该有的一样不能少，类型写错、多给字段都拒绝", () => {
  const more = { kinds: ["merged", "review_rejected"], groupId: "wg-101-abc123" };
  const accepted: readonly (readonly [JournalProcedure, unknown])[] = [
    ["listByIssue", LIST_BY_ISSUE], ["listByIssue", { ...LIST_BY_ISSUE, ...more }],
    ["listByTime", LIST_BY_TIME], ["listByTime", { ...LIST_BY_TIME, ...more, projectId: LIST_BY_ISSUE.projectId }],
    ["listOpen", {}], ["listOpen", { projectId: LIST_BY_ISSUE.projectId, groupId: more.groupId }],
  ];
  const rejected: readonly (readonly [JournalProcedure, unknown])[] = [
    ["listByIssue", { issue: 101 }], ["listByIssue", { projectId: LIST_BY_ISSUE.projectId }],
    ["listByIssue", { ...LIST_BY_ISSUE, kinds: ["merge"] }], ["listByIssue", { ...LIST_BY_ISSUE, repo: "acme/widgets" }],
    ["listByTime", { from: LIST_BY_TIME.from }], ["listByTime", { ...LIST_BY_TIME, from: "昨天" }], ["listByTime", { ...LIST_BY_TIME, kinds: ["merge"] }],
    ["listOpen", { issue: 101 }],
  ];
  expect(accepted.filter(([name, input]) => !accepts(name, input))).toEqual([]);
  expect(rejected.filter(([name, input]) => accepts(name, input))).toEqual([]);
});

it("看板事件多一种 journal_changed：只有项目和单号，解散时单号为 null，带上说明原文就不合格式", () => {
  const event = { kind: "journal_changed", seq: 3, serverTime: LIST_BY_TIME.to, projectId: LIST_BY_ISSUE.projectId, issue: 101 };
  const valid = (value: unknown): boolean => contractExports.Segment5BoardEventSchema.safeParse(value).success;
  expect([valid(event), valid({ ...event, issue: null })]).toEqual([true, true]);
  expect([valid({ ...event, note: "原文" }), valid({ ...event, projectId: undefined })]).toEqual([false, false]);
});

it("commit 和 projectId 入参的 JSON Schema 为单个 string，供命令行生成纯文本参数", () => {
  const inputOf = (name: JournalProcedure): z.ZodType => {
    const path = ["contractParts", PART_KEY, "contract", "journal", name, "~orpc", "inputSchema"];
    const schema = path.reduce<unknown>((owner, key) => (key === "contractParts" ? Reflect.get(contractExports, key) : readRecordProperty(owner, key)), undefined);
    if (!(schema instanceof z.ZodType)) throw new Error(`missing inputSchema for journal.${name}`);
    return schema;
  };
  const noteProps = readRecordProperty(z.toJSONSchema(inputOf("note"), { unrepresentable: "any" }), "properties");
  const commitProp = readRecordProperty(noteProps, "commit");
  expect(readRecordProperty(commitProp, "type")).toBe("string");
  expect(readRecordProperty(commitProp, "anyOf")).toBeUndefined();

  const listProps = readRecordProperty(z.toJSONSchema(inputOf("listByIssue"), { unrepresentable: "any" }), "properties");
  const projectIdProp = readRecordProperty(listProps, "projectId");
  expect(readRecordProperty(projectIdProp, "type")).toBe("string");
  expect(readRecordProperty(projectIdProp, "anyOf")).toBeUndefined();
});
