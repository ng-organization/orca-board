// 验收测试：#1419 进度总览契约里新增的「要操作」「没记答复」标记和「升级前留下 N 件」列表。
// 口径见 #1419 正文与交接留言；字段名（unrecorded、beforeUpdate）在报告中标明，供实现对齐。
import { expect, it } from "vitest";
import { z } from "zod";
import { assembleContract } from "../api-definition/contract-parts.ts";
import { readRecordProperty } from "../api-definition/procedure.ts";

const PART_MODULE = "./overview.part.ts";
const PROJECT = "repo:0123456789abcdef";
const SINCE = "2026-12-20T08:00:00.000Z";

async function overviewSchema(): Promise<z.ZodType> {
  const module: unknown = await import(PART_MODULE);
  const { parts } = assembleContract({ contract: {}, commonSchemas: {} }, [{ file: "work-groups/overview.part.ts", module }]);
  const schema = readRecordProperty(readRecordProperty(readRecordProperty(parts, "work-groups/overview"), "values"), "WorkOverviewSchema");
  if (!(schema instanceof z.ZodType)) throw new Error(`${PART_MODULE} 的 values 里没有 WorkOverviewSchema`);
  return schema;
}

const emptyBlock = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };

function baseOverview(waiting: unknown): unknown {
  return {
    generatedAt: "2026-12-20T09:00:00.000Z",
    waiting,
    inProgress: emptyBlock,
    queued: emptyBlock,
    justMerged: emptyBlock,
  };
}

function waitingItem(fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: "report/wg-101_1",
    kind: "answer",
    unrecorded: false,
    question: "要不要现在执行迁移？",
    issue: { projectId: PROJECT, projectName: "widgets", number: 101, title: "进度总览" },
    agentName: "负责人",
    since: SINCE,
    target: { type: "agent", agentId: "m1:t_liaison" },
    ...fields,
  };
}

function beforeUpdateItem(fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: "report/legacy_1",
    question: "升级前留下的问题",
    since: SINCE,
    ...fields,
  };
}

function okWaiting(items: readonly unknown[] = [], beforeUpdate: readonly unknown[] = []): Record<string, unknown> {
  return { status: "ok", items, beforeUpdate, gaps: [], unrecordedCount: 0 };
}

it("waiting.kind 新增 act（要操作），与原有四种都收，不存在的值照拒", async () => {
  const schema = await overviewSchema();
  for (const kind of ["answer", "approval", "login", "act", "review"]) {
    expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ kind })]))).success, kind).toBe(true);
  }
  expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ kind: "made_up" })]))).success).toBe(false);
});

it("waiting 条目带必填布尔字段 unrecorded（没记答复），可与 act 并存", async () => {
  const schema = await overviewSchema();
  expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ unrecorded: false })]))).success).toBe(true);
  expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ unrecorded: true })]))).success).toBe(true);
  expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ kind: "act", unrecorded: true })]))).success).toBe(true);

  const missingUnrecorded = waitingItem();
  Reflect.deleteProperty(missingUnrecorded, "unrecorded");
  expect(schema.safeParse(baseOverview(okWaiting([missingUnrecorded]))).success).toBe(false);
  expect(schema.safeParse(baseOverview(okWaiting([waitingItem({ unrecorded: "yes" })]))).success).toBe(false);
});

it("waiting 查到了时必带 beforeUpdate 数组，每条严格只含 report/ 合规 id、question、since", async () => {
  const schema = await overviewSchema();
  expect(schema.safeParse(baseOverview(okWaiting([], []))).success).toBe(true);
  expect(schema.safeParse(baseOverview(okWaiting([], [beforeUpdateItem()]))).success).toBe(true);

  expect(schema.safeParse(baseOverview(emptyBlock)).success, "缺少 beforeUpdate 应拒").toBe(false);
  expect(schema.safeParse(baseOverview(okWaiting([], [beforeUpdateItem({ extra: 1 })]))).success, "多余字段应拒").toBe(false);
  expect(schema.safeParse(baseOverview(okWaiting([], [beforeUpdateItem({ since: "昨天" })]))).success, "非法时间应拒").toBe(false);

  for (const field of ["id", "question", "since"]) {
    const missing = beforeUpdateItem();
    Reflect.deleteProperty(missing, field);
    expect(schema.safeParse(baseOverview(okWaiting([], [missing]))).success, `缺少 ${field}`).toBe(false);
  }
  for (const badId of ["report/box2/t1#1", "report/m1:t1", "agent/m1:t1", `review/${PROJECT}#1`, "report/"]) {
    expect(schema.safeParse(baseOverview(okWaiting([], [beforeUpdateItem({ id: badId })]))).success, badId).toBe(false);
  }
});

it("waiting 整块查不到时不带 beforeUpdate（保持 status + gaps 严格形状）", async () => {
  const schema = await overviewSchema();
  const unavailable = { status: "unavailable", gaps: [{ source: "inbox", projectId: null, githubReason: null }] };
  expect(schema.safeParse(baseOverview(unavailable)).success).toBe(true);
  expect(schema.safeParse(baseOverview({ ...unavailable, beforeUpdate: [] })).success).toBe(false);
});
