// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ConversationTelemetrySchema,
  GetAgentQuotaOutputSchema,
  type AgentSummary,
  type ConversationTelemetry,
  type GetAgentQuotaOutput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";
import {
  formatCompactTokens,
  formatContextTriggerAriaLabel,
  isLongRoleLabel,
  resolveContextUsageDisplay,
} from "./context-usage-format.ts";

const REF_NOW_MS = Date.parse("2026-12-19T08:00:00.000Z");

function makeAgent(overrides: Readonly<Record<string, unknown>> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "release-lead",
    parentTerminalId: null,
    roleLabel: "lead",
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: "2026-12-19T07:55:00.000Z",
    activity: null,
    turnSeq: 1,
    ...overrides,
  });
}

function makeTelemetry(overrides: Readonly<Record<string, unknown>> = {}): ConversationTelemetry {
  return ConversationTelemetrySchema.parse({
    modelId: "claude-opus-5-5",
    modelShortName: "Opus 5.5",
    modelFullName: "Claude Opus 5.5",
    effort: "xhigh",
    contextUsage: { usedTokens: 237_000, maxTokens: 1_000_000, usedPct: 23.7 },
    ...overrides,
  });
}

function makeQuota(overrides: Readonly<Record<string, unknown>> = {}): GetAgentQuotaOutput {
  return GetAgentQuotaOutputSchema.parse({
    agentId: "m1:t1",
    provider: "claude_code",
    status: "matched",
    unavailableReason: null,
    accountId: "2",
    slotNumber: 2,
    shortName: "claude-pro",
    poolKey: null,
    fiveHour: { status: "measured", usedPct: 81, resetsAt: "2026-12-19T10:00:00.000Z" },
    sevenDay: { status: "measured", usedPct: 40, resetsAt: "2026-12-22T08:00:00.000Z" },
    hasHighUsage: true,
    dataUpdatedAt: "2026-12-19T08:00:00.000Z",
    stale: false,
    fetchedAt: "2026-12-19T08:00:00.000Z",
    ...overrides,
  });
}

function setViewportDesktop(desktop: boolean): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: desktop ? 1280 : 390,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("1024") ? desktop : false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

function renderBar(params: {
  readonly locale?: Locale;
  readonly agent?: AgentSummary | null;
  readonly telemetry?: ConversationTelemetry | null;
  readonly quota?: GetAgentQuotaOutput | null;
  readonly manualTerminalMode?: boolean;
}) {
  return render(
    <ConversationHeaderBar
      locale={params.locale ?? "zh-CN"}
      agent={params.agent === undefined ? makeAgent() : params.agent}
      telemetry={params.telemetry ?? null}
      quota={params.quota ?? null}
      referenceNowMs={REF_NOW_MS}
      manualTerminalMode={params.manualTerminalMode === true}
      onToggleSessions={() => undefined}
      onToggleTerminalMode={() => undefined}
    />,
  );
}

afterEach(() => {
  cleanup();
});

it("formats compact token numbers, role truncation threshold, and context trigger aria-labels accurately", () => {
  expect(formatCompactTokens(0)).toBe("0");
  expect(formatCompactTokens(850)).toBe("850");
  expect(formatCompactTokens(1_500)).toBe("1.5k");
  expect(formatCompactTokens(237_000)).toBe("237k");
  expect(formatCompactTokens(1_000_000)).toBe("1M");
  expect(formatCompactTokens(1_500_000)).toBe("1.5M");

  expect(isLongRoleLabel("负责人")).toBe(false);
  expect(isLongRoleLabel("Reviewer")).toBe(false);
  expect(isLongRoleLabel("跨团队发布协调与回滚值守总负责人")).toBe(true);

  const reported = resolveContextUsageDisplay({
    usedTokens: 237_000,
    maxTokens: 1_000_000,
    usedPct: 23.7,
  });
  const unreported = resolveContextUsageDisplay(null);
  expect(formatContextTriggerAriaLabel("zh-CN", reported, null)).toBe(
    "上下文用量 24%，查看模型与账号额度",
  );
  expect(formatContextTriggerAriaLabel("zh-CN", reported, makeQuota())).toBe(
    "上下文用量 24%，账号 5 小时 额度已用 81%",
  );
  expect(formatContextTriggerAriaLabel("en", unreported, null)).toBe(
    "Context usage not reported, view model and account quota",
  );
  expect(
    formatContextTriggerAriaLabel(
      "en",
      unreported,
      makeQuota({
        fiveHour: { status: "not_reported" },
        sevenDay: { status: "measured", usedPct: 86, resetsAt: null },
      }),
    ),
  ).toBe("Context usage not reported, account 7d quota 86% used");
});

it("renders subtitle segments in exact order, hides missing effort or model, and marks only long custom roles for priority truncation", () => {
  setViewportDesktop(true);
  const { unmount } = renderBar({
    locale: "zh-CN",
    agent: makeAgent({ roleLabel: "lead" }),
    telemetry: makeTelemetry(),
  });
  const meta = screen.getByTestId("conversation-header-meta");
  expect(meta.textContent).toBe("负责人·Claude Code·Opus 5.5·超高·处理中");
  expect(screen.getByText("负责人").classList.contains("shrink-0")).toBe(true);
  unmount();

  const manualNoEffort = renderBar({
    locale: "zh-CN",
    agent: makeAgent({ roleLabel: null }),
    telemetry: makeTelemetry({ effort: null }),
  });
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe(
    "Claude Code·Opus 5.5·处理中",
  );
  manualNoEffort.unmount();

  const noModelWithStaleEffort = renderBar({
    locale: "en",
    agent: makeAgent({ roleLabel: "worker", provider: "agy" }),
    telemetry: makeTelemetry({
      modelId: null,
      modelShortName: null,
      modelFullName: null,
      effort: "high",
      contextUsage: null,
    }),
  });
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("Worker·agy·Processing");
  noModelWithStaleEffort.unmount();

  renderBar({
    locale: "zh-CN",
    agent: makeAgent({ roleLabel: "跨团队发布协调与回滚值守总负责人" }),
    telemetry: makeTelemetry({ modelShortName: "Sonnet 5.5", effort: "max" }),
  });
  expect(
    screen.getByText("跨团队发布协调与回滚值守总负责人").classList.contains("meta-role-long"),
  ).toBe(true);
});

it("renders context ring tiers, 100% compact typography, red quota dot, and opens/closes desktop Popover details", async () => {
  setViewportDesktop(true);
  const user = userEvent.setup();

  const { unmount } = renderBar({
    locale: "zh-CN",
    telemetry: makeTelemetry({
      contextUsage: { usedTokens: 1_000_000, maxTokens: 1_000_000, usedPct: 100 },
    }),
    quota: makeQuota(),
  });

  const trigger = screen.getByRole("button", { name: /上下文用量 100%/u });
  expect(trigger.textContent).toBe("100%");
  const pctNode = screen.getByText("100%");
  expect(pctNode.classList.contains("text-ring-pct-tight")).toBe(true);
  expect(pctNode.classList.contains("text-danger-fg")).toBe(true);
  expect(trigger.parentElement?.querySelectorAll(".bg-danger-fg").length).toBe(1);

  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "模型与用量" });
  expect(dialog.textContent).toContain("Claude Opus 5.5");
  expect(dialog.textContent).toContain("超高");
  expect(dialog.textContent).toContain("1M / 1M");
  expect(dialog.textContent).toContain("#2 · claude-pro");
  expect(dialog.textContent).toContain("5 小时");
  expect(dialog.textContent).toContain("81%");

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  unmount();
});

it("opens mobile bottom sheet with unreported context, third-party pool badge, and closes via Close button", async () => {
  setViewportDesktop(false);
  const user = userEvent.setup();

  renderBar({
    locale: "en",
    agent: makeAgent({ provider: "agy", roleLabel: "reviewer" }),
    telemetry: makeTelemetry({
      modelId: "gemini-4-neon-high",
      modelShortName: "Neon",
      modelFullName: "Gemini 4 Neon",
      effort: "high",
      contextUsage: null,
    }),
    quota: makeQuota({
      provider: "agy",
      slotNumber: 7,
      shortName: null,
      poolKey: "third_party",
      fiveHour: { status: "unlimited" },
      sevenDay: { status: "measured", usedPct: 85, resetsAt: "2026-12-22T08:00:00.000Z" },
      hasHighUsage: true,
    }),
  });

  const trigger = screen.getByRole("button", { name: /Context usage not reported/u });
  expect(trigger.textContent).toBe("—");
  await user.click(trigger);

  const sheet = await screen.findByRole("dialog", { name: "Model & usage" });
  expect(sheet.textContent).toContain("Gemini 4 Neon");
  expect(sheet.textContent).toContain("agy does not report context usage");
  expect(sheet.textContent).toContain("#7");
  expect(sheet.textContent).toContain("Third-party");
  expect(sheet.textContent).toContain("Unlimited");
  expect(sheet.textContent).toContain("85%");

  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
