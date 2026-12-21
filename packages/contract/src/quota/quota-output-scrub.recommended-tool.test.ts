// 验收测试：#1019（#1014 子单 1）AC3 防泄露部分——scrubEmailFromQuotaOutput 对分组上的 recommendedTool
// 照常放行干净内容，并拦截、清理 toolName / installCommand 里混入的邮箱或未脱敏家目录路径。只看函数输出。
import { describe, expect, it } from "vitest";
import {
  ListQuotaOutputSchema,
  scrubEmailFromQuotaOutput,
  type ListQuotaOutput,
  type QuotaProviderGroup,
} from "../index.ts";

const TS = "2026-12-20T08:00:00Z";
const FAKE_EMAIL = "alice@example.com";
const FAKE_HOME = "/home/alice/.local/bin";

function groupWithTool(provider: QuotaProviderGroup["provider"], tool: unknown): QuotaProviderGroup {
  const group: QuotaProviderGroup = {
    provider,
    status: "unavailable",
    unavailableReason: "not_configured",
    dataUpdatedAt: null,
    accounts: [],
  };
  Reflect.set(group, "recommendedTool", tool);
  return group;
}

function outputOf(groups: readonly QuotaProviderGroup[]): ListQuotaOutput {
  return { providers: [...groups], fetchedAt: TS, cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

function toolAt(result: ReturnType<typeof scrubEmailFromQuotaOutput>, idx: number): unknown {
  const group = result.output.providers[idx];
  return group === undefined ? undefined : Reflect.get(group, "recommendedTool");
}

/** 清理后的 recommendedTool：要么整体为 null，要么仍是对象且两个字段都不带泄露片段。 */
function expectCleanedTool(tool: unknown, leak: string): void {
  expect(tool, "recommendedTool must stay on the group (object or null)").not.toBeUndefined();
  expect(JSON.stringify(tool)).not.toContain(leak);
}

describe("#1019 AC3 scrubEmailFromQuotaOutput 覆盖 recommendedTool", () => {
  it("AC3：干净的 recommendedTool 与 null 原样保留，不算命中", () => {
    const clean = { toolName: "claude-swap", installCommand: "uv tool install claude-swap" };
    const result = scrubEmailFromQuotaOutput(outputOf([groupWithTool("claude_code", clean), groupWithTool("agy", null)]));
    expect(result.scrubbed).toBe(false);
    expect(result.hitCount).toBe(0);
    expect(toolAt(result, 0)).toEqual(clean);
    expect(toolAt(result, 1)).toBeNull();
    expect(ListQuotaOutputSchema.safeParse(result.output).success).toBe(true);
  });

  it.each([
    {
      label: "toolName 混入邮箱",
      tool: { toolName: `claude-swap ${FAKE_EMAIL}`, installCommand: "uv tool install claude-swap" },
      leak: FAKE_EMAIL,
    },
    {
      label: "installCommand 混入邮箱",
      tool: { toolName: "claude-swap", installCommand: `uv tool install claude-swap --owner ${FAKE_EMAIL}` },
      leak: FAKE_EMAIL,
    },
    {
      label: "toolName 混入家目录路径",
      tool: { toolName: `${FAKE_HOME}/claude-swap`, installCommand: "uv tool install claude-swap" },
      leak: "/home/alice",
    },
    {
      label: "installCommand 混入家目录路径",
      tool: { toolName: "claude-swap", installCommand: `${FAKE_HOME}/uv tool install claude-swap` },
      leak: "/home/alice",
    },
  ])("AC3：$label 时被拦截并清理，输出不带泄露片段、仍符合契约", ({ tool, leak }) => {
    const result = scrubEmailFromQuotaOutput(outputOf([groupWithTool("claude_code", tool)]));
    expect(result.scrubbed).toBe(true);
    expect(result.hitCount).toBeGreaterThan(0);
    expect(result.scrubbedPaths.some((path) => path.includes("recommendedTool"))).toBe(true);
    expectCleanedTool(toolAt(result, 0), leak);
    expect(JSON.stringify(result.output)).not.toContain(leak);
    expect(JSON.stringify(result.scrubbedPaths)).not.toContain(leak);
    expect(ListQuotaOutputSchema.safeParse(result.output).success).toBe(true);
  });

  it("AC3：一个分组的 recommendedTool 泄露不影响另一个分组的干净 recommendedTool", () => {
    const leaky = { toolName: "agy-swap", installCommand: `install-agy --for ${FAKE_EMAIL}` };
    const clean = { toolName: "claude-swap", installCommand: "uv tool install claude-swap" };
    const result = scrubEmailFromQuotaOutput(outputOf([groupWithTool("agy", leaky), groupWithTool("claude_code", clean)]));
    expect(result.scrubbed).toBe(true);
    expectCleanedTool(toolAt(result, 0), FAKE_EMAIL);
    expect(toolAt(result, 1)).toEqual(clean);
  });
});
