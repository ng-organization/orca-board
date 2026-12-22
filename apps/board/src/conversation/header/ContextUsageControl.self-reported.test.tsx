// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ConversationTelemetrySchema,
  GetAgentQuotaOutputSchema,
} from "@orca-board/contract";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

const REF_NOW_MS = Date.parse("2026-12-19T08:00:00.000Z");

afterEach(() => {
  cleanup();
});

function setDesktopViewport(): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("1024"), media: query, onchange: null,
      addListener: () => undefined, removeListener: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
    }),
  });
}

it("renders self-reported badge, reset window label, expired muted state, and updates live when crossing staleAt", () => {
  setDesktopViewport();
  vi.useFakeTimers();
  try {
    const onQuotaDetailsOpen = vi.fn();
    render(
      <ConversationHeaderBar
        locale="zh-CN"
        agent={AgentSummarySchema.parse({
          id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
          projectId: "repo:1111111111111111", name: "manual-claude", parentTerminalId: null,
          roleLabel: null, groupLabel: null, provider: "claude_code", status: "working",
          waitingKind: null, statusSince: "2026-12-19T07:55:00.000Z", activity: null, turnSeq: 1,
        })}
        telemetry={ConversationTelemetrySchema.parse({
          modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5",
          effort: "high", contextUsage: { usedTokens: 237_000, maxTokens: 1_000_000, usedPct: 23.7 },
        })}
        quota={GetAgentQuotaOutputSchema.parse({
          agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null,
          source: "session_self_reported", accountId: null, slotNumber: null, shortName: null, poolKey: null,
          fiveHour: { status: "measured", usedPct: 96, resetsAt: "2026-12-19T07:59:00.000Z" },
          sevenDay: { status: "measured", usedPct: 85, resetsAt: "2026-12-22T08:00:00.000Z" },
          hasHighUsage: true, dataUpdatedAt: "2026-12-19T07:45:10.000Z",
          staleAt: "2026-12-19T08:00:10.000Z", stale: false, fetchedAt: "2026-12-19T08:00:00.000Z",
        })}
        referenceNowMs={REF_NOW_MS}
        manualTerminalMode={false}
        onToggleSessions={() => undefined}
        onToggleTerminalMode={() => undefined}
        onQuotaDetailsOpen={onQuotaDetailsOpen}
      />,
    );

    const trigger = screen.getByRole("button", { name: /上下文用量/u });
    expect(trigger.parentElement?.querySelectorAll(".bg-danger-fg").length).toBe(1);

    fireEvent.click(trigger);
    expect(onQuotaDetailsOpen).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog", { name: "模型与用量" });
    expect(dialog.textContent).toContain("对话自报");
    expect(dialog.textContent).toContain("已重置 · 待刷新");
    expect(dialog.textContent).not.toContain("96%");
    expect(dialog.textContent).toContain("85%");
    expect(dialog.textContent).toContain("截至 14 分钟前");
    expect(dialog.textContent).not.toContain("已过期");

    act(() => {
      vi.advanceTimersByTime(10_500);
    });
    expect(dialog.textContent).toContain("已过期 · 截至 15 分钟前");
    expect(screen.getByText("85%").classList.contains("text-danger-fg")).toBe(false);
    expect(trigger.parentElement?.querySelectorAll(".bg-danger-fg").length).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("renders agy reported contextUsage percentages, 70%/90% color classes, ratio, and third-party quota without unreported fallback (#1171)", () => {
  for (const [desktop, usedTokens, usedPct, pctText, ratioText, ringClass] of [
    [true, 450_000, 45, "45%", "450k / 1M", "text-text-primary"],
    [false, 750_000, 75, "75%", "750k / 1M", "text-status-waiting-fg"],
    [false, 930_000, 93, "93%", "930k / 1M", "text-danger-fg"],
  ] as const) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: desktop ? 1280 : 390 });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("1024") ? desktop : false, media: query, onchange: null,
        addListener: () => undefined, removeListener: () => undefined,
        addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
      }),
    });
    render(
      <ConversationHeaderBar
        locale="zh-CN"
        agent={AgentSummarySchema.parse({
          id: "m1:g1", terminalId: "m1:g1", machineCode: "m1", machineLabel: null,
          projectId: "repo:1111111111111111", name: "agy-opus-worker", parentTerminalId: null,
          roleLabel: "worker", groupLabel: null, provider: "agy", status: "working",
          waitingKind: null, statusSince: "2026-12-19T07:55:00.000Z", activity: null, turnSeq: 1,
        })}
        telemetry={ConversationTelemetrySchema.parse({
          modelId: "claude-opus-5-5-high", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5",
          effort: "high", contextUsage: { usedTokens, maxTokens: 1_000_000, usedPct },
        })}
        quota={GetAgentQuotaOutputSchema.parse({
          agentId: "m1:g1", provider: "agy", status: "matched", unavailableReason: null,
          accountId: "7", slotNumber: 7, shortName: "agy-pro-07", poolKey: "third_party",
          fiveHour: { status: "measured", usedPct: 37, resetsAt: "2026-12-19T10:00:00.000Z" },
          sevenDay: { status: "measured", usedPct: 64, resetsAt: "2026-12-22T08:00:00.000Z" },
          hasHighUsage: false, dataUpdatedAt: "2026-12-19T08:00:00.000Z",
          stale: false, fetchedAt: "2026-12-19T08:00:00.000Z",
        })}
        referenceNowMs={REF_NOW_MS}
        manualTerminalMode={false}
        onToggleSessions={() => undefined}
        onToggleTerminalMode={() => undefined}
      />,
    );
    const trigger = screen.getByRole("button", { name: new RegExp(`上下文用量 ${pctText}`, "u") });
    expect(screen.getByText(pctText).classList.contains(ringClass)).toBe(true);
    fireEvent.click(trigger);
    const sheet = screen.getByRole("dialog", { name: "模型与用量" });
    expect(sheet.textContent).toContain("Claude Opus 5.5");
    expect(sheet.textContent).toContain(ratioText);
    expect(sheet.textContent).toContain("37%");
    expect(sheet.textContent).toContain("64%");
    expect(sheet.textContent).not.toContain("不报上下文用量");
    expect(sheet.textContent).not.toContain("—");
    cleanup();
  }
});
