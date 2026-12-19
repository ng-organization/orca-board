// 验收测试：#940（#737 对话页头 1/2）第 1 条（模型元数据、上下文用量与分级纯函数、openapi.json 新路径）
// 与第 2 条的契约部分（角色表 effort 字段）。
// 新导出用命名空间按名读取并在运行时判型：功能未写时测试跑不过但能过类型检查与 lint，补齐导出后无需改动。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type UnknownRecord = Readonly<Record<string, unknown>>;

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ONE_MILLION = 1_000_000;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按名取 `@orca-board/contract` 根入口导出的函数，调用结果一律当 unknown 看。 */
function callExport(name: string, ...args: readonly unknown[]): unknown {
  const fn: unknown = Reflect.get(contractNamespace, name);
  if (typeof fn !== "function") throw new Error(`@orca-board/contract 根入口没有导出函数 ${name}`);
  const result: unknown = Reflect.apply(fn, undefined, args);
  return result;
}

function parseModel(raw: string, explicitEffort?: string): UnknownRecord {
  const result = explicitEffort === undefined ? callExport("parseModelMetadata", raw) : callExport("parseModelMetadata", raw, explicitEffort);
  if (!isRecord(result)) throw new Error(`parseModelMetadata(${raw}) 没有返回对象：${JSON.stringify(result)}`);
  return result;
}

interface ModelSample {
  readonly raw: string;
  readonly expected: UnknownRecord;
}

const CLAUDE_SAMPLES: readonly ModelSample[] = [
  {
    raw: "claude-opus-5-5",
    expected: { modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: null, maxContextTokens: ONE_MILLION },
  },
  { raw: "claude-sonnet-5-5", expected: { modelShortName: "Sonnet 5.5", modelFullName: "Claude Sonnet 5.5", effort: null, maxContextTokens: ONE_MILLION } },
  { raw: "claude-opus-4-5", expected: { effort: null, maxContextTokens: 200_000 } },
  { raw: "claude-opus-4-5[1m]", expected: { effort: null, maxContextTokens: ONE_MILLION } },
  { raw: "claude-opus-5-5-high", expected: { modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: "high" } },
];

const AGY_SAMPLES: readonly ModelSample[] = [
  { raw: "gemini-4-neon-high", expected: { modelShortName: "Neon", modelFullName: "Gemini 4 Neon", effort: "high", maxContextTokens: null } },
  { raw: "gemini-4-neon-xhigh", expected: { modelShortName: "Neon", modelFullName: "Gemini 4 Neon", effort: "xhigh", maxContextTokens: null } },
  { raw: "gemini-helium-high", expected: { modelShortName: "Helium", modelFullName: "Gemini Helium", effort: "high", maxContextTokens: null } },
  { raw: "gemini-4-carbon-high", expected: { modelShortName: "Carbon", modelFullName: "Gemini 4 Carbon", effort: "high", maxContextTokens: null } },
  { raw: "gemini-4-hydrogen-high", expected: { modelShortName: "Hydrogen", modelFullName: "Gemini 4 Hydrogen", effort: "high", maxContextTokens: null } },
  {
    raw: "gemini-pro-orchestrator-neon",
    expected: { modelShortName: "Orchestrator (Neon)", modelFullName: "Orchestrator (Neon)", effort: null, maxContextTokens: null },
  },
];

describe("#940 第 1 条 parseModelMetadata 准确无猜", () => {
  it.each(CLAUDE_SAMPLES)("#940 第 1 条 Claude 模型 $raw：简称、全名、强度与满额上下文窗口", ({ raw, expected }) => {
    expect(parseModel(raw)).toMatchObject(expected);
  });

  it.each(AGY_SAMPLES)("#940 第 1 条 agy 模型 $raw：简称、全名、强度来自编号后缀，满额窗口不猜（null）", ({ raw, expected }) => {
    expect(parseModel(raw)).toMatchObject(expected);
  });

  it("#940 第 1 条 未知或自定义模型：原样保留名称，窗口与强度都不猜（null）", () => {
    expect(parseModel("acme-inhouse-model-7")).toMatchObject({
      modelShortName: "acme-inhouse-model-7",
      modelFullName: "acme-inhouse-model-7",
      effort: null,
      maxContextTokens: null,
    });
  });

  it("#940 第 1 条 显式强度优先于模型编号里的强度后缀", () => {
    expect(parseModel("claude-opus-5-5-high", "low")).toMatchObject({ modelShortName: "Opus 5.5", effort: "low" });
    expect(parseModel("gemini-4-neon-high", "max")).toMatchObject({ modelShortName: "Neon", effort: "max" });
  });
});

describe("#940 第 1 条 computeContextUsage 与 classifyContextUsageLevel", () => {
  it.each([
    { usedTokens: 237_000, usedPct: 23.7 },
    { usedTokens: 700_000, usedPct: 70 },
    { usedTokens: 900_000, usedPct: 90 },
  ])("#940 第 1 条 按满额窗口算百分比：$usedTokens / 1M → $usedPct", ({ usedTokens, usedPct }) => {
    const usage = callExport("computeContextUsage", usedTokens, ONE_MILLION);
    expect(usage).toMatchObject({ usedTokens, maxTokens: ONE_MILLION });
    expect(isRecord(usage) ? Object.keys(usage).sort() : usage).toEqual(["maxTokens", "usedPct", "usedTokens"]);
    expect(isRecord(usage) ? usage["usedPct"] : undefined).toBeCloseTo(usedPct, 9);
  });

  it.each([
    { usedPct: 69.9, level: "normal" },
    { usedPct: 70, level: "warning" },
    { usedPct: 89.9, level: "warning" },
    { usedPct: 90, level: "critical" },
  ])("#940 第 1 条 用量分级边界：$usedPct% → $level", ({ usedPct, level }) => {
    expect(callExport("classifyContextUsageLevel", usedPct)).toBe(level);
  });
});

describe("#940 第 1 条 openapi.json", () => {
  it("#940 第 1 条 docs/reference/openapi.json 已含 GET /quota/agents/{agentId}", () => {
    const spec = contractNamespace.parseJson(readFileSync(resolve(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), z.looseObject({ paths: z.record(z.string(), z.unknown()) }));
    const path = spec.paths["/quota/agents/{agentId}"];
    expect(path, "openapi.json 的 paths 里没有 /quota/agents/{agentId}").toBeDefined();
    expect(isRecord(path) ? Object.keys(path) : []).toContain("get");
  });
});

const BASE_ROLE = {
  id: "reviewer",
  layer: 2,
  displayName: "Reviewer",
  summary: "Reviews worker changes using a model from a different vendor.",
  invocation: "cli",
  aiProgram: "claude_code",
  model: "claude-opus-5-5",
  toolPolicy: "read_only",
} as const;

describe("#940 第 2 条 RoleEntrySchema 的 effort", () => {
  it.each(["low", "medium", "high", "xhigh", "max"])("#940 第 2 条 接受合法强度 %s 并原样保留", (effort) => {
    const parsed = contractNamespace.RoleEntrySchema.safeParse({ ...BASE_ROLE, effort });
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(Reflect.get(parsed.data ?? {}, "effort")).toBe(effort);
  });

  it.each([{ effort: "ultra" }, { effort: "none" }, { effort: "" }, { effort: 3 }])("#940 第 2 条 拒绝非法强度 $effort", ({ effort }) => {
    expect(contractNamespace.RoleEntrySchema.safeParse({ ...BASE_ROLE, effort }).success).toBe(false);
  });
});
