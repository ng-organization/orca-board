// 验收测试：#1342「要你定」的条目分开存——上报多带的几样收什么、拒什么（接口口径第 2、3 节，补充一第 1 节）。
// 走正式入口：上报用 ReportPayloadSchema，收件箱用 WorkGroupInboxEntrySchema；`ask`、`answer` 的形状从 decision-item.ts 运行时读取，
// 没写时跑不过，但能过类型检查与 lint。标「守护」的现在就该绿。
import { expect, it } from "vitest";
import { z } from "zod";
import { ReportPayloadSchema, WorkGroupInboxEntrySchema } from "../index.ts";

const DECISION_ITEM = "./decision-item.ts";
const OLD_DECIDE = {
  kind: "decide", question: "**要不要现在迁移？**旧库还有 3 张表在用", options: ["现在迁", "先不迁", "只迁一半"],
  recommendation: "先不迁", reason: "今天没有回滚窗口",
};
const SPENDS = { costsMoney: true, sendsOut: false, irreversible: false };
const HARMLESS = { costsMoney: false, sendsOut: false, irreversible: false };
const ACT = { ...OLD_DECIDE, needs: "act", steps: ["打开设置", "点「同意」"], device: "phone" };

type Fields = Readonly<Record<string, unknown>>;

const accepts = (payload: Fields): boolean => ReportPayloadSchema.safeParse(payload).success;
const repeated = (count: number): string[] => [...new Array<null>(count).keys()].map((i) => `第 ${String(i + 1)} 步`);

async function schemaNamed(name: string): Promise<z.ZodType> {
  const loaded: unknown = await import(DECISION_ITEM);
  const found: unknown = Reflect.get(Object(loaded), name);
  if (!(found instanceof z.ZodType)) throw new Error(`${DECISION_ITEM} 没有导出 ${name}`);
  return found;
}

it("守护：老写法（只有问题、选项、推荐、理由）照收，多写不认识的字段照拒", () => {
  expect(ReportPayloadSchema.parse(OLD_DECIDE)).toMatchObject(OLD_DECIDE);
  expect(accepts({ ...OLD_DECIDE, whatever: "x" })).toBe(false);
});

it("新的几样都收，原样留着：不定会怎样、每个选项的后果、上一版编号，和动手的步骤、设备", () => {
  const decide = { ...OLD_DECIDE, ifUndecided: "今晚的发布要往后推", optionEffects: [SPENDS, null, HARMLESS], replaces: "t5#3" };
  expect(ReportPayloadSchema.parse(decide)).toMatchObject(decide);
  expect(ReportPayloadSchema.parse(ACT)).toMatchObject(ACT);
  for (const device of ["phone", "computer", "any"]) expect(accepts({ ...ACT, device }), device).toBe(true);
  expect(accepts({ ...OLD_DECIDE, needs: "act", steps: ["插上线"] }), "设备可以不写").toBe(true);
});

it("后果没写的选项存 null；后果只写一半的拒收，不替他补成「没事」", () => {
  const parsed = z.looseObject({ optionEffects: z.array(z.unknown()) })
    .parse(ReportPayloadSchema.parse({ ...OLD_DECIDE, optionEffects: [null, SPENDS, null] }));
  expect(parsed.optionEffects).toEqual([null, SPENDS, null]);
  expect(accepts({ ...OLD_DECIDE, optionEffects: [{ costsMoney: true }, null, null] })).toBe(false);
  const untouched: unknown = ReportPayloadSchema.parse(OLD_DECIDE);
  expect(JSON.stringify(untouched), "整项没写也不能冒出「不花钱」").not.toContain("false");
});

it.each<readonly [string, Fields]>([
  ["后果比选项少", { ...OLD_DECIDE, optionEffects: [SPENDS, null] }],
  ["后果比选项多", { ...OLD_DECIDE, optionEffects: [null, null, null, null] }],
  ["后果里有不认识的一样", { ...OLD_DECIDE, optionEffects: [{ ...SPENDS, slow: true }, null, null] }],
  ["要人动手却没写步骤", { ...OLD_DECIDE, needs: "act" }],
  ["步骤是空的", { ...ACT, steps: [] }],
  ["步骤超过 20 条", { ...ACT, steps: repeated(21) }],
  ["只要人定却写了步骤", { ...OLD_DECIDE, needs: "decide", steps: ["点一下"] }],
  ["没说要动手却写了步骤", { ...OLD_DECIDE, steps: ["点一下"] }],
  ["没说要动手却写了设备", { ...OLD_DECIDE, device: "phone" }],
  ["设备不认识", { ...ACT, device: "watch" }],
  ["needs 不认识", { ...OLD_DECIDE, needs: "maybe" }],
  ["不定会怎样是空的", { ...OLD_DECIDE, ifUndecided: "" }],
  ["不定会怎样超过 1000 字", { ...OLD_DECIDE, ifUndecided: "长".repeat(1001) }],
  ["动手也要给两个选项", { ...ACT, options: ["现在做"] }],
])("拒收：%s", (label, payload) => {
  // 先确认同一份底子是收的，免得因为别的缘故被拒也算过。
  expect(accepts({ ...OLD_DECIDE, ifUndecided: "长".repeat(1000), optionEffects: [null, null, null] })).toBe(true);
  expect(accepts({ ...ACT, steps: repeated(20) })).toBe(true);
  expect(accepts(payload), label).toBe(false);
});

const ASK = {
  question: OLD_DECIDE.question, options: OLD_DECIDE.options, recommendation: OLD_DECIDE.recommendation, reason: OLD_DECIDE.reason,
  ifUndecided: "今晚的发布要往后推", optionEffects: [SPENDS, null, HARMLESS],
  version: 2, since: "2026-12-20T07:00:00.000Z", fromLead: true, issueNumber: 1342, projectId: "repo:0123456789abcdef",
};
const ANSWER = { at: "2026-12-20T08:00:00.000Z", by: { kind: "owner", terminalId: null }, text: "选 A，先不做迁移", via: "sent", deliveredTo: "m1:t1" };
const ENTRY = {
  id: "t1#4", seq: 4, time: "2026-12-20T07:30:00.000Z", from: "t1", role: "lead", kind: "decide", summary: "要不要现在迁移", links: [], read: false,
};

it("ask：版本从 1 起；单号、项目认不出写 null", async () => {
  const schema = await schemaNamed("InboxAskSchema");
  expect(schema.parse(ASK)).toMatchObject(ASK);
  expect(schema.safeParse({ ...ASK, issueNumber: null, projectId: null }).success).toBe(true);
  for (const bad of [{ version: 0 }, { since: "昨天" }, { fromLead: "是" }, { optionEffects: [SPENDS] }]) {
    expect(schema.safeParse({ ...ASK, ...bad }).success, JSON.stringify(bad)).toBe(false);
  }
});

it("answer：谁答的五种、送过还是只记，答复 1–4000 字", async () => {
  const schema = await schemaNamed("InboxAnswerSchema");
  for (const kind of ["owner", "coordinator", "dispatcher", "lead", "self"]) {
    expect(schema.safeParse({ ...ANSWER, by: { kind, terminalId: "m1:t9" }, text: "好".repeat(4000) }).success, kind).toBe(true);
  }
  expect(schema.safeParse({ ...ANSWER, via: "received", deliveredTo: null }).success).toBe(true);
  for (const bad of [{ text: "" }, { text: "好".repeat(4001) }, { via: "guessed" }, { by: { kind: "worker", terminalId: null } }]) {
    expect(schema.safeParse({ ...ANSWER, ...bad }).success, JSON.stringify(bad).slice(0, 60)).toBe(false);
  }
});

it("收件箱条目：升级前的旧条目照读，新的三样 ask、supersededBy、answer 也读得出来", () => {
  expect(WorkGroupInboxEntrySchema.parse(ENTRY)).toEqual(ENTRY);
  const full = { ...ENTRY, ask: ASK, supersededBy: "t1#5", answer: ANSWER };
  expect(WorkGroupInboxEntrySchema.parse(full)).toMatchObject(full);
});
