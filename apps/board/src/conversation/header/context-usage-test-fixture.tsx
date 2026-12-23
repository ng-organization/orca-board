import {
  AgentSummarySchema,
  ConversationTelemetrySchema,
  GetAgentQuotaOutputSchema,
  type AgentSummary,
  type ConversationTelemetry,
  type GetAgentQuotaOutput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { fireEvent, render, screen, type RenderResult } from "@testing-library/react";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

export const REF_NOW_MS = Date.parse("2026-12-19T08:00:00.000Z");

export function makeAgent(overrides: Readonly<Record<string, unknown>> = {}): AgentSummary {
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

export function makeTelemetry(overrides: Readonly<Record<string, unknown>> = {}): ConversationTelemetry {
  return ConversationTelemetrySchema.parse({
    modelId: "claude-opus-5-5",
    modelShortName: "Opus 5.5",
    modelFullName: "Claude Opus 5.5",
    effort: "xhigh",
    contextUsage: { usedTokens: 237_000, maxTokens: 1_000_000, usedPct: 23.7 },
    ...overrides,
  });
}

export function makeQuota(overrides: Readonly<Record<string, unknown>> = {}): GetAgentQuotaOutput {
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

export function setViewportDesktop(desktop: boolean): void {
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

export function renderBar(params: {
  readonly locale?: Locale;
  readonly agent?: AgentSummary | null;
  readonly telemetry?: ConversationTelemetry | null;
  readonly quota?: GetAgentQuotaOutput | null;
  readonly manualTerminalMode?: boolean;
  readonly onQuotaDetailsOpen?: () => void;
}): RenderResult {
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
      {...(params.onQuotaDetailsOpen !== undefined ? { onQuotaDetailsOpen: params.onQuotaDetailsOpen } : {})}
    />,
  );
}

/** Self-reported quota received 14m50s before REF_NOW_MS, expiring 10s after it. */
export function makeSelfReportedQuota(overrides: Readonly<Record<string, unknown>> = {}): GetAgentQuotaOutput {
  return makeQuota({
    source: "session_self_reported", accountId: null, slotNumber: null, shortName: null,
    fiveHour: { status: "measured", usedPct: 30, resetsAt: "2026-12-19T10:00:00.000Z" },
    sevenDay: { status: "measured", usedPct: 85, resetsAt: "2026-12-22T08:00:00.000Z" },
    dataUpdatedAt: "2026-12-19T07:45:10.000Z", staleAt: "2026-12-19T08:00:10.000Z",
    ...overrides,
  });
}

/** The context ring button; its name mentions the context usage in either language. */
export function getContextTrigger(): HTMLElement {
  return screen.getByRole("button", { name: /\u4e0a\u4e0b\u6587\u7528\u91cf|Context usage/u });
}

export function countQuotaAlertDots(trigger: HTMLElement): number {
  return trigger.parentElement?.querySelectorAll(".bg-danger-fg").length ?? 0;
}

export function openContextDetails(): HTMLElement {
  fireEvent.click(getContextTrigger());
  return screen.getByRole("dialog");
}
