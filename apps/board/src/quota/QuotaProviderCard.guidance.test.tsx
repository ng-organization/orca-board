// @vitest-environment happy-dom
/// <reference types="vite/client" />
// 验收测试：#1021（#1014 子单 3）额度页卡片的缺工具提示，管验收标准 AC1–AC4 的组件部分与 AC2 的防写死源码校验。
// 只看渲染出来的文字：推荐工具一律用假的工具名与安装命令（不是 claude-swap），卡片写出什么全看后台给的 recommendedTool；
// 源码校验扫 packages/i18n/ 与 apps/board/src/quota/ 的非测试源码，确认没有写死默认工具名或安装命令。
import type { QuotaAccount, QuotaProviderGroup, QuotaRecommendedTool } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { QuotaProviderCard } from "./QuotaProviderCard.tsx";

const NOW_MS = Date.parse("2026-12-18T10:00:00.000Z");
const HAN_OR_FULLWIDTH = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const NO_TOOL_ZH = "暂时没有公开的查询工具";
const NO_TOOL_EN = "No public query tool available yet";

const TOOL_A: QuotaRecommendedTool = {
  toolName: "demo-quota-tool",
  installCommand: "demo-pkg install demo-quota-tool --with-very-long-flag-for-wrap-check",
};
const TOOL_B: QuotaRecommendedTool = { toolName: "other-meter", installCommand: "pipx install other-meter" };

afterEach(() => {
  cleanup();
});

function unavailable(
  provider: QuotaProviderGroup["provider"],
  reason: "not_configured" | "command_not_found",
  recommendedTool: QuotaRecommendedTool | null | undefined,
): QuotaProviderGroup {
  const base: QuotaProviderGroup = { provider, status: "unavailable", unavailableReason: reason, dataUpdatedAt: null, accounts: [] };
  return recommendedTool === undefined ? base : { ...base, recommendedTool };
}

function cardText(locale: Locale, group: QuotaProviderGroup): string {
  const { container } = render(<QuotaProviderCard locale={locale} group={group} referenceNowMs={NOW_MS} />);
  const text = container.textContent;
  cleanup();
  return text;
}

/** 工具名在安装命令以外单独出现（不只是安装命令里顺带的那一段）。 */
function outsideCommand(text: string, tool: QuotaRecommendedTool): string {
  return text.replaceAll(tool.installCommand, "");
}

describe("#1021 AC1 有公开工具但未配置：卡片写清装什么、怎么装、装完点刷新", () => {
  it("#1021 AC1：not_configured 且有 recommendedTool 时，中文卡片写出工具名、整条安装命令与装完点刷新", () => {
    const text = cardText("zh-CN", unavailable("claude_code", "not_configured", TOOL_A));
    expect(text).toContain(TOOL_A.installCommand);
    expect(outsideCommand(text, TOOL_A)).toContain(TOOL_A.toolName);
    expect(text).toMatch(/刷新/u);
  });

  it("#1021 AC1：切英文后同一张卡片写出工具名、安装命令与 refresh 提示，且不含中文", () => {
    const text = cardText("en", unavailable("claude_code", "not_configured", TOOL_A));
    expect(text).toContain(TOOL_A.installCommand);
    expect(outsideCommand(text, TOOL_A)).toContain(TOOL_A.toolName);
    expect(text).toMatch(/refresh/iu);
    expect(text.match(HAN_OR_FULLWIDTH)?.[0] ?? "").toBe("");
  });
});

describe("#1021 AC2 卡片文字跟着后台给的 recommendedTool 走", () => {
  it("#1021 AC2：换一组 recommendedTool 后卡片显示新工具名与新安装命令，不留旧值", () => {
    const first = cardText("zh-CN", unavailable("claude_code", "not_configured", TOOL_A));
    const second = cardText("zh-CN", unavailable("claude_code", "not_configured", TOOL_B));
    expect(first).toContain(TOOL_A.installCommand);
    expect(second).toContain(TOOL_B.installCommand);
    expect(outsideCommand(second, TOOL_B)).toContain(TOOL_B.toolName);
    expect(second).not.toContain(TOOL_A.toolName);
    expect(second).not.toContain("demo-pkg");
  });

  it("#1021 AC2：command_not_found 且有 recommendedTool 时，在「查不到 · 找不到命令」下方一并给出工具名与安装命令（中英）", () => {
    const zh = cardText("zh-CN", unavailable("claude_code", "command_not_found", TOOL_A));
    expect(zh).toContain("查不到 · 找不到命令");
    expect(zh).toContain(TOOL_A.installCommand);
    expect(outsideCommand(zh, TOOL_A)).toContain(TOOL_A.toolName);
    expect(zh.indexOf("查不到 · 找不到命令")).toBeLessThan(zh.indexOf(TOOL_A.installCommand));

    const en = cardText("en", unavailable("claude_code", "command_not_found", TOOL_A));
    expect(en).toMatch(/command not found/iu);
    expect(en).toContain(TOOL_A.installCommand);
    expect(en.match(HAN_OR_FULLWIDTH)?.[0] ?? "").toBe("");
  });
});

describe("#1021 AC3 没有公开工具的程序照实显示", () => {
  for (const [label, tool] of [["recommendedTool 为 null", null], ["没有 recommendedTool 字段", undefined]] as const) {
    it(`#1021 AC3：not_configured 且${label}时，中文写「暂时没有公开的查询工具」，不提 quota_command`, () => {
      for (const provider of ["agy", "codex"] as const) {
        const text = cardText("zh-CN", unavailable(provider, "not_configured", tool));
        expect(text, provider).toContain(NO_TOOL_ZH);
        expect(text, provider).not.toContain("quota_command");
        expect(text, provider).not.toContain("[providers.");
      }
    });

    it(`#1021 AC3：not_configured 且${label}时，英文写 No public query tool available yet，不含中文、不提 quota_command`, () => {
      for (const provider of ["agy", "codex"] as const) {
        const text = cardText("en", unavailable(provider, "not_configured", tool));
        expect(text, provider).toContain(NO_TOOL_EN);
        expect(text, provider).not.toContain("quota_command");
        expect(text.match(HAN_OR_FULLWIDTH)?.[0] ?? "", provider).toBe("");
      }
    });
  }
});

describe("#1021 AC4 已配置时正常有数", () => {
  it("#1021 AC4：有账号的分组即使带着 recommendedTool，也只列账号与百分比，不显示缺工具提示", () => {
    const account: QuotaAccount = {
      accountId: "1", slotNumber: 1, shortName: null, active: true, disabled: false, planLabel: "Pro",
      fiveHour: { status: "measured", usedPct: 34, resetsAt: null }, sevenDay: { status: "measured", usedPct: 28, resetsAt: null },
      extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: "2026-12-18T10:00:00.000Z", lastKnownAt: null, retryAt: null,
    };
    const group: QuotaProviderGroup = {
      provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: "2026-12-18T10:00:00.000Z",
      recommendedTool: TOOL_A, accounts: [account],
    };
    const text = cardText("zh-CN", group);
    expect(text).toContain("34%");
    expect(text).toContain("28%");
    for (const hint of [TOOL_A.toolName, TOOL_A.installCommand, NO_TOOL_ZH, "quota_command"]) expect(text).not.toContain(hint);
  });
});

// ───────── AC2 防写死：词典与额度页源码里没有默认工具名或安装命令 ─────────
const HARDCODED = [/claude-swap/u, /uv\s+tool\s+install/u];

// 照 Vite 的 glob 原样读源码文字（看板这一块不引 Node 内置模块）；测试文件本身会写这些字样，不算。
const SOURCES = import.meta.glob<string>(
  [
    "../../../../packages/i18n/**/*.{ts,tsx}",
    "./**/*.{ts,tsx}",
    "!../../../../packages/i18n/node_modules/**",
    "!../../../../packages/i18n/**/*.test.{ts,tsx}",
    "!./**/*.test.{ts,tsx}",
  ],
  { query: "?raw", import: "default", eager: true },
);

it("#1021 AC2：packages/i18n/ 与 apps/board/src/quota/ 的非测试源码不写死 claude-swap 或 uv tool install 安装命令", () => {
  const files = Object.keys(SOURCES);
  expect(files.filter((file) => file.includes("packages/i18n/")).length, "扫到了中英词典源码").toBeGreaterThan(5);
  expect(files.filter((file) => file.startsWith("./")), "扫到了额度页源码").toContain("./QuotaProviderCard.tsx");
  const zhQuota = Object.entries(SOURCES).find(([file]) => file.endsWith("/zh-CN/quota.ts"))?.[1] ?? "";
  expect(zhQuota, "读到的是源码原文（中文额度词典里有 quota.refresh 这个键）").toContain('"quota.refresh"');
  const hits = Object.entries(SOURCES).flatMap(([file, text]) =>
    HARDCODED.filter((pattern) => pattern.test(text)).map((pattern) => `${file} 含 ${pattern.source}`));
  expect(hits).toEqual([]);
});
