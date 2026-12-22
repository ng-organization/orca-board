// 验收测试：#1171 第 1 条（单测层）。agy 的会话遥测：对话记录里读到的已用 token 数，按模型元数据表里已知的上下文窗口算出
// 已用、上限与百分比（百分比按 70% / 90% 分档）；模型窗口未知或记录里没有用量时 contextUsage 仍是 null（不猜窗口、不读屏幕）。
// 对话记录解析与接口层见 header-telemetry-agy-1171.integration.test.ts。
import { classifyContextUsageLevel } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { buildConversationTelemetry, type RawConversationTelemetry } from "./conversation-telemetry.ts";

function agyTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t1171", name: "agy-1171", parent: null, labels: {}, argv: ["agy"], cwd: "/tmp/work",
    state: "live", created_ms: 1, title: "", turn: 1, reported: true, pid: 4100,
    status: { state: "working", app: "agy" }, ...overrides,
  };
}

const managed = (model: string): HerdrTerminal => agyTerminal({ labels: { "orca.managed": "1", "orca.model": model } });
const manual = (model: string): HerdrTerminal => agyTerminal({ argv: ["agy", "--model", model, "--mode", "auto"] });
const raw = (modelId: string | null, usedTokens: number | null): RawConversationTelemetry => ({ modelId, effort: null, usedTokens });

describe("#1171 第 1 条 agy 遥测按已知窗口算上下文用量", () => {
  it.each([
    { how: "编排起（orca.model）", terminal: managed("claude-sonnet-5-5-high"), model: "claude-sonnet-5-5-high", used: 450_000, pct: 45, level: "normal" },
    { how: "手动起（argv --model）", terminal: manual("claude-opus-5-5-high"), model: "claude-opus-5-5-high", used: 750_000, pct: 75, level: "warning" },
    { how: "编排起，快满", terminal: managed("claude-opus-5-5-high"), model: "claude-opus-5-5-high", used: 930_000, pct: 93, level: "critical" },
  ])("#1171 第 1 条 $how 跑 $model（1M 窗口）：已用 $used → $pct%（$level）", ({ terminal, model, used, pct, level }) => {
    const telemetry = buildConversationTelemetry(terminal, "agy", raw(model, used));
    expect(telemetry.modelId).toBe(model);
    expect(telemetry.contextUsage, `contextUsage：${JSON.stringify(telemetry.contextUsage)}`).toMatchObject({ usedTokens: used, maxTokens: 1_000_000 });
    expect(telemetry.contextUsage?.usedPct ?? -1).toBeCloseTo(pct, 6);
    expect(classifyContextUsageLevel(telemetry.contextUsage?.usedPct ?? -1)).toBe(level);
  });

  it("#1171 第 1 条 对话记录里的 model 没写时，按终端标签 / argv 的模型找窗口照样算出用量", () => {
    const telemetry = buildConversationTelemetry(managed("claude-sonnet-5-5-high"), "agy", raw(null, 120_000));
    expect(telemetry.contextUsage).toMatchObject({ usedTokens: 120_000, maxTokens: 1_000_000 });
    expect(telemetry.contextUsage?.usedPct ?? -1).toBeCloseTo(12, 6);
  });

  it.each([
    { how: "模型窗口未知（编排起）", terminal: managed("orca-unknown-model-1171"), modelId: "orca-unknown-model-1171", used: 450_000 },
    { how: "模型窗口未知（手动起）", terminal: manual("orca-unknown-model-1171"), modelId: "orca-unknown-model-1171", used: 450_000 },
    { how: "没有模型", terminal: agyTerminal(), modelId: null, used: 450_000 },
    { how: "已知窗口但记录里还没有用量", terminal: managed("claude-sonnet-5-5-high"), modelId: "claude-sonnet-5-5-high", used: null },
  ])("#1171 第 1 条 $how：contextUsage 仍是 null（不猜窗口）", ({ terminal, modelId, used }) => {
    expect(buildConversationTelemetry(terminal, "agy", raw(modelId, used)).contextUsage).toBeNull();
  });
});
